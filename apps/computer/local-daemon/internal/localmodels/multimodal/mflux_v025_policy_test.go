package multimodal

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func writeSyntheticSafetensorsFile(t *testing.T, path string, metadata map[string]any) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("mkdir safetensors parent: %v", err)
	}
	header := map[string]any{
		"weight": map[string]any{
			"dtype":        "U8",
			"shape":        []int{1},
			"data_offsets": []int{0, 1},
		},
	}
	if metadata != nil {
		header["__metadata__"] = metadata
	}
	hdrBytes, err := json.Marshal(header)
	if err != nil {
		t.Fatalf("marshal safetensors header: %v", err)
	}
	var lenBuf [8]byte
	binary.LittleEndian.PutUint64(lenBuf[:], uint64(len(hdrBytes)))
	buf := make([]byte, 0, 8+len(hdrBytes)+1)
	buf = append(buf, lenBuf[:]...)
	buf = append(buf, hdrBytes...)
	buf = append(buf, 0x01)
	if err := os.WriteFile(path, buf, 0o600); err != nil {
		t.Fatalf("write safetensors %s: %v", path, err)
	}
}

func seedManagedMFluxWeights(t *testing.T, modelBase, dirName, repoID string, quantLevel string) string {
	t.Helper()
	dir := filepath.Join(modelBase, "multimodal", "mflux", dirName)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir managed weights: %v", err)
	}
	var meta map[string]any
	if quantLevel != "" {
		meta = map[string]any{"quantization_level": quantLevel}
	}
	shardRel := "transformer/0.safetensors"
	shardPath := filepath.Join(dir, filepath.FromSlash(shardRel))
	writeSyntheticSafetensorsFile(t, shardPath, meta)
	st, err := os.Stat(shardPath)
	if err != nil {
		t.Fatalf("stat shard: %v", err)
	}
	if repoID != "" {
		manifest := map[string]any{
			"schema_version":   2,
			"repo_id":          repoID,
			"artifact_repo_id": repoID,
			"artifacts": []map[string]any{
				{
					"repo_id":          repoID,
					"resolved_repo_id": repoID,
					"files": []map[string]any{
						{"path": shardRel, "size": st.Size()},
					},
				},
			},
		}
		raw, _ := json.Marshal(manifest)
		if err := os.WriteFile(filepath.Join(dir, ".complete.json"), raw, 0o600); err != nil {
			t.Fatalf("write .complete.json: %v", err)
		}
	}
	return dir
}

func seedHFHubCacheSnapshot(t *testing.T, hfHubCache, repoID, rev, quantLevel string, useSymlink bool) string {
	t.Helper()
	return seedCompleteHFHubSnapshot(t, hfHubCache, repoID, rev, quantLevel, useSymlink)
}

func TestMFluxSecurityVersionParsingEdgeCases(t *testing.T) {
	t.Parallel()

	cases := []struct {
		raw       string
		wantOK    bool
		minTarget string
		wantGE    bool
	}{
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

		{raw: "13.0.0", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: true},
		{raw: "13.0.0.post1", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: true},
		{raw: "13.1.0", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: true},
		{raw: "13.0.0rc1", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "13.0.0-rc.1", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "13.0.0a1", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "13.0.0b2", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "12.9.9", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},
		{raw: "12.1.0", wantOK: true, minTarget: MinMFluxPillowVersion, wantGE: false},

		{raw: "3.11", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: true},
		{raw: "3.11.0", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: true},
		{raw: "3.12.4", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: true},
		{raw: "3.11.0rc1", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: false},
		{raw: "3.10.15", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: false},
		{raw: "3.10.14", wantOK: true, minTarget: MinMFluxPythonVersion, wantGE: false},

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

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	binProbe := defaultProbeMFluxRuntime(t.Context(), exe, nil)
	if binProbe.Source != "unknown" {
		t.Fatalf("expected unknown probe for compiled Go test binary, got %+v", binProbe)
	}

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
	st := adapter.Status()
	if len(st.Presets) != 2 {
		t.Fatalf("F2a must keep existing 2 builtin presets unchanged, got %d", len(st.Presets))
	}
	raw, err := json.Marshal(st)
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
		"pillow_vulnerable",
		"security_floor_ok",
		"prequantized_supported",
		"recommended_quant_tier",
		"capabilities",
	} {
		if _, exists := doc[key]; !exists {
			t.Fatalf("missing additive contract key %q in MFluxStatus JSON: %s", key, string(raw))
		}
	}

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
		p2, err := shebangAdapter.probeRuntimeForBinary(t.Context(), mfluxScript)
		if err != nil || p2 != p1 {
			t.Fatalf("cached shebang probe = (%+v, %v), want %+v", p2, err, p1)
		}
		callsRaw, _ := os.ReadFile(counterFile)
		if len(callsRaw) != 1 {
			t.Fatalf("expected 1 probe invocation due to cache hit, got %d", len(callsRaw))
		}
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

func TestMFluxQuantTierSelectionAndCLIArgsV025(t *testing.T) {
	t.Parallel()

	tierCases := []struct {
		ram  uint64
		want string
	}{
		{0, MFluxQuantTierQ4},
		{8 * giB, MFluxQuantTierQ3},
		{15 * giB, MFluxQuantTierQ3},
		{16 * giB, MFluxQuantTierQ4},
		{24 * giB, MFluxQuantTierQ4},
		{32 * giB, MFluxQuantTierQ8},
		{48 * giB, MFluxQuantTierQ8},
		{64 * giB, MFluxQuantTierBF16},
		{128 * giB, MFluxQuantTierBF16},
	}
	for _, tc := range tierCases {
		if got := RecommendedMFluxQuantTier(tc.ram); got != tc.want {
			t.Fatalf("RecommendedMFluxQuantTier(%d) = %q, want %q", tc.ram, got, tc.want)
		}
	}

	// Valid and invalid ParseMFluxQuantTier inputs.
	if got, err := ParseMFluxQuantTier("auto"); err != nil || got != "" {
		t.Fatalf("ParseMFluxQuantTier(auto) = (%q, %v)", got, err)
	}
	if _, err := ParseMFluxQuantTier("q6"); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for q6, got %v", err)
	}
	if _, err := ParseMFluxQuantTier("q4;rm -rf /"); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for injection, got %v", err)
	}

	flux2, _ := LookupImagePreset(PresetFlux2Klein4BID)
	zimg, _ := LookupImagePreset(PresetZImageTurboID)
	baseReq := ImageGenerateRequest{Model: flux2.ID, Prompt: "alpine peak", Width: 1024, Height: 1024, Steps: 4}

	// On 24 GiB with explicit bf16, redline clamps to q4.
	clampedPlan, err := ResolveMFluxExecutionPlan(flux2, ImageGenerateRequest{
		Model: flux2.ID, Prompt: "alpine peak", Width: 1024, Height: 1024, Steps: 4, Quantization: "bf16",
	}, MFluxPolicyContext{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      ComputeSafeMultimodalBudget(24*giB, 0),
		PinnedBaselineBytes:  DefaultPinnedReserveBytes,
		MFluxVersion:         "0.25.0",
		MFluxV025Supported:   true,
	})
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan clamped: %v", err)
	}
	if clampedPlan.QuantTier != MFluxQuantTierQ4 || !clampedPlan.QuantClamped || !clampedPlan.PrequantizedFastPath {
		t.Fatalf("expected clamp to q4 prequantized fast path, got %+v", clampedPlan)
	}
	if clampedPlan.ResolvedRepoID != "mflux-community/flux2-klein-4b-mflux-q4" {
		t.Fatalf("unexpected resolved repo: %+v", clampedPlan)
	}

	// CLI args: local dir uses --model <dir> --base-model <alias> without --path or -q.
	localArgs := buildMFluxCLIArgsWithPlan(flux2, baseReq, "/tmp/out.png", "", "/models/flux2", clampedPlan, nil)
	if slices.Contains(localArgs, "--path") || slices.Contains(localArgs, "-q") {
		t.Fatalf("local checkpoint CLI args must omit --path and -q, got %v", localArgs)
	}
	if !slices.Contains(localArgs, "/models/flux2") || !slices.Contains(localArgs, "--base-model") || !slices.Contains(localArgs, "flux2-klein-4b") {
		t.Fatalf("local checkpoint CLI args missing --model/--base-model: %v", localArgs)
	}

	// CLI args: explicit v0.25.0 bf16 emits -q none; legacy 0.24.0 omits -q.
	bf16V025 := MFluxExecutionPlan{PresetID: zimg.ID, QuantTier: MFluxQuantTierBF16, QuantBits: 0, MFluxV025Supported: true}
	zReq := ImageGenerateRequest{Model: zimg.ID, Prompt: "poster", Width: 1024, Height: 1024, Steps: 9}
	bf16Args := buildMFluxCLIArgsWithPlan(zimg, zReq, "/tmp/out.png", "", "", bf16V025, nil)
	if !slices.Contains(bf16Args, "-q") || !slices.Contains(bf16Args, "none") {
		t.Fatalf("expected -q none for v0.25.0 bf16, got %v", bf16Args)
	}
	bf16Legacy := MFluxExecutionPlan{PresetID: zimg.ID, QuantTier: MFluxQuantTierBF16, QuantBits: 0, MFluxV025Supported: false}
	legacyArgs := buildMFluxCLIArgsWithPlan(zimg, zReq, "/tmp/out.png", "", "", bf16Legacy, nil)
	if slices.Contains(legacyArgs, "-q") {
		t.Fatalf("expected legacy 0.24.0 bf16 to omit -q, got %v", legacyArgs)
	}

	// Legacy 0.24.0 q4 adds conversion RAM spike whereas v0.25.0 pre-quantized does not.
	p024, err := ResolveMFluxExecutionPlan(zimg, zReq, MFluxPolicyContext{
		HostTotalMemoryBytes: 24 * giB,
		MFluxVersion:         "0.24.0",
		MFluxV025Supported:   false,
	})
	if err != nil {
		t.Fatalf("resolve 0.24: %v", err)
	}
	p025, err := ResolveMFluxExecutionPlan(zimg, zReq, MFluxPolicyContext{
		HostTotalMemoryBytes: 24 * giB,
		MFluxVersion:         "0.25.0",
		MFluxV025Supported:   true,
	})
	if err != nil {
		t.Fatalf("resolve 0.25: %v", err)
	}
	if p024.PrequantizedFastPath || !p025.PrequantizedFastPath {
		t.Fatalf("prequantized mismatch: 0.24=%+v 0.25=%+v", p024, p025)
	}
	if p024.EstimatedPeakBytes <= p025.EstimatedPeakBytes {
		t.Fatalf("expected 0.24 peak (%d) > 0.25 prequantized peak (%d)", p024.EstimatedPeakBytes, p025.EstimatedPeakBytes)
	}
}

func TestMFluxQuantSafetensorsUnsupportedQ6AndUnknownProvenance(t *testing.T) {
	t.Parallel()
	flux2, _ := LookupImagePreset(PresetFlux2Klein4BID)

	// 1. Unsuffixed local directory with sharded transformer index + quantization_level="6" must be DECLINED.
	baseQ6 := t.TempDir()
	q6Dir := filepath.Join(baseQ6, "multimodal", "mflux", PresetFlux2Klein4BID)
	if err := os.MkdirAll(filepath.Join(q6Dir, "transformer"), 0o700); err != nil {
		t.Fatalf("mkdir q6Dir: %v", err)
	}
	indexJSON := `{"weight_map":{"block.0.weight":"diffusion_pytorch_model-00001-of-00002.safetensors"}}`
	if err := os.WriteFile(filepath.Join(q6Dir, "transformer", "model.safetensors.index.json"), []byte(indexJSON), 0o600); err != nil {
		t.Fatalf("write index: %v", err)
	}
	writeSyntheticSafetensorsFile(t,
		filepath.Join(q6Dir, "transformer", "diffusion_pytorch_model-00001-of-00002.safetensors"),
		map[string]any{"quantization_level": "6"},
	)
	if w, ok := inspectLocalModelWeights(baseQ6, q6Dir, flux2); ok {
		t.Fatalf("unsupported q6 safetensors directory must be declined, got %+v", w)
	}

	// 2. Adding a .complete.json manifest naming a q6 repository must also be DECLINED.
	q6Manifest := `{"repo_id":"mflux-community/flux2-klein-4b-mflux-q6","artifact_repo_id":"mflux-community/flux2-klein-4b-mflux-q6"}`
	if err := os.WriteFile(filepath.Join(q6Dir, ".complete.json"), []byte(q6Manifest), 0o600); err != nil {
		t.Fatalf("write q6 manifest: %v", err)
	}
	if w, ok := inspectLocalModelWeights(baseQ6, q6Dir, flux2); ok {
		t.Fatalf("manifest naming q6 repository must be declined, got %+v", w)
	}

	// 3. Unmanifested, unsuffixed directory with headerless dummy safetensors (unverified tier) must be DECLINED.
	baseUnverified := t.TempDir()
	unvDir := filepath.Join(baseUnverified, "multimodal", "mflux", PresetFlux2Klein4BID)
	if err := os.MkdirAll(unvDir, 0o700); err != nil {
		t.Fatalf("mkdir unvDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(unvDir, "model.safetensors"), []byte("unverified-raw-bytes"), 0o600); err != nil {
		t.Fatalf("write unverified safetensors: %v", err)
	}
	if w, ok := inspectLocalModelWeights(baseUnverified, unvDir, flux2); ok {
		t.Fatalf("unverified local weights without manifest/suffix/header must be declined, got %+v", w)
	}

	// 4. Unsuffixed directory with verified quantization_level="4" and NO .complete.json
	//    is accepted as q4 while retaining unknown repo provenance (RepoID == "").
	baseVerifiedNoRepo := t.TempDir()
	verDir := seedManagedMFluxWeights(t, baseVerifiedNoRepo, PresetFlux2Klein4BID, "", "4")
	w, ok := inspectLocalModelWeights(baseVerifiedNoRepo, verDir, flux2)
	if !ok || w.QuantTier != MFluxQuantTierQ4 || w.RepoID != "" {
		t.Fatalf("expected verified q4 with unknown provenance (empty RepoID), got ok=%v w=%+v", ok, w)
	}
	plan, err := ResolveMFluxExecutionPlan(flux2, ImageGenerateRequest{
		Model: flux2.ID, Prompt: "test", Width: 1024, Height: 1024, Steps: 4, Quantization: "q4",
	}, MFluxPolicyContext{
		HostTotalMemoryBytes: 24 * giB,
		MFluxVersion:         "0.25.0",
		MFluxV025Supported:   true,
		HasLocalWeights:      true,
		LocalWeightsRepoID:   w.RepoID,
	})
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan: %v", err)
	}
	if plan.ResolvedRepoID != "" {
		t.Fatalf("local weights without established repo must retain empty ResolvedRepoID, got %q", plan.ResolvedRepoID)
	}
}

func TestMFluxQuantAttachedPeerAdmissionAndMismatch(t *testing.T) {
	t.Parallel()

	var peerHits atomic.Int32
	var receivedBody map[string]any
	peerReplyQuant := "bf16"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peerHits.Add(1)
		receivedBody = nil
		_ = json.NewDecoder(r.Body).Decode(&receivedBody)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data":         []map[string]string{{"b64_json": base64.StdEncoding.EncodeToString(tinyPNG)}},
			"quantization": peerReplyQuant,
		})
	}))
	defer srv.Close()

	// 1. Unconfirmed attached peer (even with probed mflux 0.25.0) MUST reject
	//    explicit quantization overrides BEFORE Acquire without evicting LLM.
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
	unconfirmedAdapter, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:    srv.URL,
		HTTPClient: srv.Client(),
		Arbiter:    arb,
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter unconfirmed: %v", err)
	}
	if _, genErr := unconfirmedAdapter.Generate(t.Context(), ImageGenerateRequest{
		Model:        PresetFlux2Klein4BID,
		Prompt:       "explicit override must fail on unconfirmed peer",
		Quantization: "q3",
	}); !errors.Is(genErr, ErrMFluxVersionUnsupported) {
		t.Fatalf("expected ErrMFluxVersionUnsupported for unconfirmed attached peer override, got %v", genErr)
	}
	if len(llm.unloadedIDs()) != 0 || peerHits.Load() != 0 {
		t.Fatalf("unconfirmed attached override must not evict LLM (%v) or hit peer (%d)", llm.unloadedIDs(), peerHits.Load())
	}

	// 2. Unconfirmed attached peer on < 16 GiB MUST NOT discount below conservative bf16 bound.
	flux2, _ := LookupImagePreset(PresetFlux2Klein4BID)
	plan12, err := ResolveMFluxExecutionPlan(flux2, ImageGenerateRequest{
		Model: flux2.ID, Prompt: "test", Width: 1024, Height: 1024, Steps: 4,
	}, MFluxPolicyContext{
		HostTotalMemoryBytes: 12 * giB,
		AttachedMode:         true,
	})
	if err != nil {
		t.Fatalf("ResolveMFluxExecutionPlan attached 12GiB: %v", err)
	}
	wantBF16Peak := (20 * giB) + (512 << 20)
	if plan12.QuantTier != MFluxQuantTierBF16 || plan12.EstimatedPeakBytes != wantBF16Peak {
		t.Fatalf("unconfirmed attached peer must reserve conservative bf16 bound %d, got %+v", wantBF16Peak, plan12)
	}

	// 3. Auto request on unconfirmed peer does NOT send quantization on wire,
	//    and surfaces only what the peer reports.
	resAuto, err := unconfirmedAdapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetZImageTurboID,
		Prompt: "auto attached call",
	})
	if err != nil {
		t.Fatalf("auto attached call: %v", err)
	}
	if _, sentQuant := receivedBody["quantization"]; sentQuant {
		t.Fatalf("unconfirmed attached peer must not receive quantization field, got %+v", receivedBody)
	}
	if resAuto.Quantization != MFluxQuantTierBF16 || resAuto.PrequantizedFastPath {
		t.Fatalf("expected peer-reported bf16 without fake fast-path, got %+v", resAuto)
	}

	// 4. Confirmed attached peer sends quantization, reserves conversion spike
	//    unless prequantized is confirmed, and warns when peer ignores requested tier.
	confirmedAdapter, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:    srv.URL,
		HTTPClient: srv.Client(),
		Arbiter: NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 32 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		}),
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{
				MFluxVersion:                "0.25.0",
				PythonVersion:               "3.12.8",
				PillowVersion:               "13.0.0",
				Source:                      "injected",
				SupportsRequestQuantization: true,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter confirmed: %v", err)
	}
	resConfirmed, err := confirmedAdapter.Generate(t.Context(), ImageGenerateRequest{
		Model:        PresetZImageTurboID,
		Prompt:       "confirmed peer ignoring q4",
		Quantization: "q4",
	})
	if err != nil {
		t.Fatalf("confirmed attached call: %v", err)
	}
	if receivedBody["quantization"] != MFluxQuantTierQ4 {
		t.Fatalf("expected confirmed peer to receive quantization=q4, got %+v", receivedBody)
	}
	if resConfirmed.Quantization != MFluxQuantTierBF16 || !strings.Contains(resConfirmed.QuantizationWarning, "instead of requested q4") {
		t.Fatalf("expected mismatch warning when peer ignores requested tier, got %+v", resConfirmed)
	}
}

func TestMFluxV025MixedBinaryStatusAndEffectiveTierParity(t *testing.T) {
	t.Parallel()

	modelBase := t.TempDir()
	seedManagedMFluxWeights(t, modelBase, PresetFlux2Klein4BID, "mflux-community/flux2-klein-4b-mflux-q4", "4")
	emptyHF := t.TempDir()

	adapter, err := NewMFluxAdapter(MFluxConfig{
		HostTotalMemoryBytes: 32 * giB,
		ModelBaseDir:         modelBase,
		Env:                  []string{"HF_HUB_CACHE=" + emptyHF},
		LookPath: func(file string) (string, error) {
			switch file {
			case MFluxFlux2CLI:
				return "/opt/mflux024/bin/" + MFluxFlux2CLI, nil
			case MFluxZImageTurboCLI:
				return "/opt/mflux025/bin/" + MFluxZImageTurboCLI, nil
			default:
				return "", errors.New("not found")
			}
		},
		RuntimeProbe: func(_ context.Context, binaryPath string) (MFluxRuntimeProbe, error) {
			if strings.Contains(binaryPath, "mflux024") {
				return MFluxRuntimeProbe{
					MFluxVersion:  "0.24.0",
					PythonVersion: "3.11.9",
					PillowVersion: "13.0.0",
					Source:        "injected",
				}, nil
			}
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.11.9",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter mixed: %v", err)
	}

	st := adapter.Status()
	if st.MFluxVersion != "" {
		t.Fatalf("mixed binary versions must omit ambiguous aggregate mflux_version, got %q", st.MFluxVersion)
	}
	if st.PrequantizedSupported != nil {
		t.Fatalf("mixed 0.24/0.25 binaries must omit ambiguous aggregate prequantized_supported, got %v", *st.PrequantizedSupported)
	}
	if st.SecurityFloorOK == nil || !*st.SecurityFloorOK {
		t.Fatalf("expected aggregate security_floor_ok=true, got %+v", st.SecurityFloorOK)
	}
	if st.Capabilities == nil || len(st.Capabilities.PresetCapabilities) != 2 {
		t.Fatalf("expected per-preset capabilities for both installed binaries, got %+v", st.Capabilities)
	}
	fluxCap := st.Capabilities.PresetCapabilities[PresetFlux2Klein4BID]
	zCap := st.Capabilities.PresetCapabilities[PresetZImageTurboID]
	if fluxCap.MFluxVersion != "0.24.0" || fluxCap.PrequantizedSupported == nil || *fluxCap.PrequantizedSupported {
		t.Fatalf("unexpected flux2 preset capability: %+v", fluxCap)
	}
	if zCap.MFluxVersion != "0.25.0" || zCap.PrequantizedSupported == nil || !*zCap.PrequantizedSupported {
		t.Fatalf("unexpected z-image preset capability: %+v", zCap)
	}
	if !slices.Contains(fluxCap.InstalledQuantTiers, MFluxQuantTierQ4) {
		t.Fatalf("expected flux2 installed_quant_tiers to contain q4, got %+v", fluxCap.InstalledQuantTiers)
	}
}

// TestMFluxOfflineAutoSelectionPrefersLocalAndNeverEvictsMissing is the
// regression gate closing Codex R2 P1-1: one-shot mflux children always run
// with HF_HUB_OFFLINE=1, so preflight must use the child's effective offline
// policy even when airgap is disabled.
func TestMFluxOfflineAutoSelectionPrefersLocalAndNeverEvictsMissing(t *testing.T) {
	// Not parallel because one subtest toggles process-wide airgap state.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "f2a-offline-test-init", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "f2a-offline-test-restore", false)
	})

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	healthyProbe := func(context.Context, string) (MFluxRuntimeProbe, error) {
		return MFluxRuntimeProbe{
			MFluxVersion:  "0.25.0",
			PythonVersion: "3.12.8",
			PillowVersion: "13.0.0",
			Source:        "injected",
		}, nil
	}

	t.Run("32GiB_AirgapOff_Q4Installed_EmptyHubCache_UsesInstalledQ4", func(t *testing.T) {
		modelBase := t.TempDir()
		q4Dir := seedManagedMFluxWeights(t, modelBase, PresetFlux2Klein4BID, "mflux-community/flux2-klein-4b-mflux-q4", "4")
		emptyHF := t.TempDir()
		argsFile := filepath.Join(t.TempDir(), "args.json")

		// 32 GiB host: SafeBudget = 22.0 GiB, pinned = 1.3 GiB -> avail = 20.7 GiB.
		// Resident 10.0 GiB LLM leaves 10.7 GiB free:
		//   - q8 (14.5 GiB) would needlessly evict the 10.0 GiB LLM AND fail offline!
		//   - installed q4 (10.5 GiB) COEXISTS cleanly with ZERO eviction!
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "resident-10g-llm", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(10.0), State: "loaded"},
			},
		}
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 32 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm,
		})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
				"HF_HUB_CACHE=" + emptyHF,
			}),
			RuntimeProbe:   healthyProbe,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		// Status effective_quant_tier must agree with automatic Generate().
		st := adapter.Status()
		if st.Capabilities == nil || st.Capabilities.PresetCapabilities[PresetFlux2Klein4BID].EffectiveQuantTier != MFluxQuantTierQ4 {
			t.Fatalf("expected status effective_quant_tier=q4, got %+v", st.Capabilities)
		}

		res, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "cozy ceramic studio",
		})
		if genErr != nil {
			t.Fatalf("Generate on 32GiB with installed q4 failed: %v", genErr)
		}
		if res.Quantization != MFluxQuantTierQ4 || !res.QuantizationClamped || res.QuantizationWarning == "" {
			t.Fatalf("expected disclosed fallback to installed q4, got %+v", res)
		}
		if res.ResolvedRepoID != "mflux-community/flux2-klein-4b-mflux-q4" || !res.PrequantizedFastPath {
			t.Fatalf("expected managed q4 provenance, got %+v", res)
		}
		if res.ArbiterStrategy != StrategyCoexist || len(llm.unloadedIDs()) != 0 {
			t.Fatalf("expected recomputed 10.5 GiB lease to coexist without evicting 10 GiB LLM, got strategy=%s unloaded=%v", res.ArbiterStrategy, llm.unloadedIDs())
		}

		rawArgs, readErr := os.ReadFile(argsFile)
		if readErr != nil {
			t.Fatalf("read argsFile: %v", readErr)
		}
		var gotArgs []string
		if err := json.Unmarshal(rawArgs, &gotArgs); err != nil {
			t.Fatalf("decode args: %v", err)
		}
		if !slices.Contains(gotArgs, q4Dir) || !slices.Contains(gotArgs, "--base-model") || slices.Contains(gotArgs, "mflux-community/flux2-klein-4b-mflux-q8") {
			t.Fatalf("CLI must load installed q4 dir instead of uncached q8 repo, got %v", gotArgs)
		}
	})

	t.Run("64GiB_AirgapOff_Q4Installed_EmptyHubCache_UsesInstalledQ4", func(t *testing.T) {
		modelBase := t.TempDir()
		q4Dir := seedManagedMFluxWeights(t, modelBase, PresetZImageTurboID, "mflux-community/z-image-turbo-mflux-q4", "4")
		emptyHF := t.TempDir()
		argsFile := filepath.Join(t.TempDir(), "args.json")

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 64 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
				"HF_HUB_CACHE=" + emptyHF,
			}),
			RuntimeProbe:   healthyProbe,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		res, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetZImageTurboID,
			Prompt: "minimalist poster",
		})
		if genErr != nil {
			t.Fatalf("Generate on 64GiB with installed q4 failed: %v", genErr)
		}
		if res.Quantization != MFluxQuantTierQ4 || !res.QuantizationClamped {
			t.Fatalf("expected fallback from uncached bf16 to installed q4, got %+v", res)
		}
		rawArgs, _ := os.ReadFile(argsFile)
		var gotArgs []string
		_ = json.Unmarshal(rawArgs, &gotArgs)
		if !slices.Contains(gotArgs, q4Dir) || slices.Contains(gotArgs, "-q") {
			t.Fatalf("expected installed q4 dir without -q none, got %v", gotArgs)
		}
	})

	t.Run("24GiB_AirgapOff_NoWeightsInstalled_EmptyHubCache_FailsBeforeAcquire", func(t *testing.T) {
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
			BinaryPath:   exe,
			ModelBaseDir: t.TempDir(),
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HF_HUB_CACHE=" + t.TempDir(),
			}),
			RuntimeProbe:   healthyProbe,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "missing offline weights must not evict LLM",
		})
		if !errors.Is(genErr, ErrMFluxLocalWeightsUnavailable) {
			t.Fatalf("expected ErrMFluxLocalWeightsUnavailable, got %v", genErr)
		}
		if len(llm.unloadedIDs()) != 0 {
			t.Fatalf("missing offline weights must NEVER evict active 24 GiB LLM, got unloaded=%v", llm.unloadedIDs())
		}
	})

	t.Run("16GiB_AirgapOff_Q4OnlyExceedsBudget_FailsBeforeAcquire", func(t *testing.T) {
		modelBase := t.TempDir()
		seedManagedMFluxWeights(t, modelBase, PresetFlux2Klein4BID, "mflux-community/flux2-klein-4b-mflux-q4", "4")
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "qwen3.5-9b", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(6.5), State: "loaded"},
			},
		}
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 16 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm,
		})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HF_HUB_CACHE=" + t.TempDir(),
			}),
			RuntimeProbe:   healthyProbe,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "uncached q3 on 16GiB must not evict LLM",
		})
		if !errors.Is(genErr, ErrMFluxLocalWeightsUnavailable) {
			t.Fatalf("expected ErrMFluxLocalWeightsUnavailable on 16GiB without q3 weights, got %v", genErr)
		}
		if len(llm.unloadedIDs()) != 0 {
			t.Fatalf("16GiB uncached q3 failure must NEVER evict resident LLM, got unloaded=%v", llm.unloadedIDs())
		}
	})

	t.Run("32GiB_AirgapOff_ExplicitUncachedQ8_FailsBeforeAcquire", func(t *testing.T) {
		modelBase := t.TempDir()
		seedManagedMFluxWeights(t, modelBase, PresetFlux2Klein4BID, "mflux-community/flux2-klein-4b-mflux-q4", "4")
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
			},
		}
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 32 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm,
		})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HF_HUB_CACHE=" + t.TempDir(),
			}),
			RuntimeProbe:   healthyProbe,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:        PresetFlux2Klein4BID,
			Prompt:       "explicit uncached q8",
			Quantization: "q8",
		})
		if !errors.Is(genErr, ErrMFluxLocalWeightsUnavailable) {
			t.Fatalf("expected ErrMFluxLocalWeightsUnavailable for unavailable explicit q8, got %v", genErr)
		}
		if len(llm.unloadedIDs()) != 0 {
			t.Fatalf("explicit unavailable tier must NEVER evict resident LLM, got unloaded=%v", llm.unloadedIDs())
		}
	})

	t.Run("32GiB_AirgapOff_SymlinkedHFHubCacheQ8_UsesQ8FastPath", func(t *testing.T) {
		modelBase := t.TempDir()
		seedManagedMFluxWeights(t, modelBase, PresetFlux2Klein4BID, "mflux-community/flux2-klein-4b-mflux-q4", "4")
		hfHub := t.TempDir()
		seedHFHubCacheSnapshot(t, hfHub, "mflux-community/flux2-klein-4b-mflux-q8", "755dc213d676", "8", true)
		argsFile := filepath.Join(t.TempDir(), "args.json")

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 32 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
				"HF_HUB_CACHE=" + hfHub,
			}),
			RuntimeProbe:   healthyProbe,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		res, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "symlinked hf cache q8",
		})
		if genErr != nil {
			t.Fatalf("Generate with symlinked HF cache q8 failed: %v", genErr)
		}
		if res.Quantization != MFluxQuantTierQ8 || res.QuantizationClamped || !res.PrequantizedFastPath || res.ResolvedRepoID != "mflux-community/flux2-klein-4b-mflux-q8" {
			t.Fatalf("expected q8 fast path from cached HF repo, got %+v", res)
		}
		rawArgs, _ := os.ReadFile(argsFile)
		var gotArgs []string
		_ = json.Unmarshal(rawArgs, &gotArgs)
		if !slices.Contains(gotArgs, "mflux-community/flux2-klein-4b-mflux-q8") || !slices.Contains(gotArgs, "--base-model") {
			t.Fatalf("expected --model <q8-repo> --base-model flux2-klein-4b, got %v", gotArgs)
		}

		// Enabling airgap ignores HF Hub cache and falls back cleanly to managed q4.
		if _, err := airgap.SetEnabled(true, "f2a-airgap-check", false); err != nil {
			t.Fatalf("enable airgap: %v", err)
		}
		defer func() { _, _ = airgap.SetEnabled(false, "f2a-airgap-restore", false) }()

		resAirgap, airgapErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "airgap prefers managed q4",
		})
		if airgapErr != nil {
			t.Fatalf("Generate under airgap failed: %v", airgapErr)
		}
		if resAirgap.Quantization != MFluxQuantTierQ4 || !resAirgap.QuantizationClamped || !strings.Contains(resAirgap.QuantizationWarning, "airgap") {
			t.Fatalf("expected airgap fallback to managed q4, got %+v", resAirgap)
		}
	})

	t.Run("HFHubCacheSymlinkEscapeOutsideRepoRejected", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			return
		}
		hfHub := t.TempDir()
		outside := filepath.Join(t.TempDir(), "escape.safetensors")
		writeSyntheticSafetensorsFile(t, outside, map[string]any{"quantization_level": "8"})
		snapDir := filepath.Join(hfHub, "models--mflux-community--flux2-klein-4b-mflux-q8", "snapshots", "deadbeef")
		if err := os.MkdirAll(filepath.Join(snapDir, "transformer"), 0o700); err != nil {
			t.Fatalf("mkdir snapDir: %v", err)
		}
		if err := os.Symlink(outside, filepath.Join(snapDir, "transformer", "0.safetensors")); err != nil {
			t.Fatalf("symlink escape: %v", err)
		}
		if hasCachedHFRepoSnapshot(hfHub, "mflux-community/flux2-klein-4b-mflux-q8") {
			t.Fatal("hasCachedHFRepoSnapshot must reject symlink escaping repo cache root")
		}
	})
}

func seedCompleteHFHubSnapshot(t *testing.T, hfHubCache, repoID, rev, quantLevel string, useSymlink bool) string {
	t.Helper()
	owner, name, ok := strings.Cut(repoID, "/")
	if !ok {
		t.Fatalf("invalid repoID %q", repoID)
	}
	repoDir := filepath.Join(hfHubCache, "models--"+owner+"--"+name)
	snapDir := filepath.Join(repoDir, "snapshots", rev)
	if err := os.MkdirAll(filepath.Join(repoDir, "refs"), 0o700); err != nil {
		t.Fatalf("mkdir refs: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "refs", "main"), []byte(rev+"\n"), 0o600); err != nil {
		t.Fatalf("write refs/main: %v", err)
	}
	var meta map[string]any
	if quantLevel != "" {
		meta = map[string]any{"quantization_level": quantLevel}
	}
	for _, comp := range []string{"vae", "transformer", "text_encoder"} {
		compDir := filepath.Join(snapDir, comp)
		if err := os.MkdirAll(compDir, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", comp, err)
		}
		targetShard := filepath.Join(compDir, "0.safetensors")
		if useSymlink && runtime.GOOS != "windows" {
			blobDir := filepath.Join(repoDir, "blobs")
			if err := os.MkdirAll(blobDir, 0o700); err != nil {
				t.Fatalf("mkdir blobs: %v", err)
			}
			blobName := "sha256-blob-" + comp
			blobPath := filepath.Join(blobDir, blobName)
			writeSyntheticSafetensorsFile(t, blobPath, meta)
			if err := os.Symlink(filepath.FromSlash("../../../blobs/"+blobName), targetShard); err != nil {
				t.Fatalf("symlink %s blob: %v", comp, err)
			}
		} else {
			writeSyntheticSafetensorsFile(t, targetShard, meta)
		}
	}
	return snapDir
}

// TestMFluxOfflineHubSnapshotCompletenessRevisionAndXDGParity reproduces
// R1 Findings 1 (P1), 2 (P1), 4 (P2), 5 (P2), 6 (P2), and 8 (P3).
func TestMFluxOfflineHubSnapshotCompletenessRevisionAndXDGParity(t *testing.T) {
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "f2a-r2-init", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "f2a-r2-restore", false)
	})

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	healthyV025 := func(context.Context, string) (MFluxRuntimeProbe, error) {
		return MFluxRuntimeProbe{
			MFluxVersion:  "0.25.0",
			PythonVersion: "3.12.8",
			PillowVersion: "13.0.0",
			Source:        "injected",
		}, nil
	}
	healthyV024 := func(context.Context, string) (MFluxRuntimeProbe, error) {
		return MFluxRuntimeProbe{
			MFluxVersion:  "0.24.0",
			PythonVersion: "3.12.8",
			PillowVersion: "13.0.0",
			Source:        "injected",
		}, nil
	}

	t.Run("P1_1_PartialQ4SnapshotFailsBeforeAcquireWithoutEviction", func(t *testing.T) {
		hfHub := t.TempDir()
		repoDir := filepath.Join(hfHub, "models--mflux-community--flux2-klein-4b-mflux-q4")
		snapDir := filepath.Join(repoDir, "snapshots", "partialrev1")
		if err := os.MkdirAll(filepath.Join(snapDir, "transformer"), 0o700); err != nil {
			t.Fatalf("mkdir partial transformer: %v", err)
		}
		writeSyntheticSafetensorsFile(t, filepath.Join(snapDir, "transformer", "0.safetensors"), map[string]any{"quantization_level": "4"})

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
			BinaryPath:   exe,
			ModelBaseDir: t.TempDir(),
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HF_HUB_CACHE=" + hfHub,
			}),
			RuntimeProbe:   healthyV025,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "partial q4 must not evict LLM",
		})
		if !errors.Is(genErr, ErrMFluxLocalWeightsUnavailable) {
			t.Fatalf("expected ErrMFluxLocalWeightsUnavailable for partial q4, got %v", genErr)
		}
		if len(llm.unloadedIDs()) != 0 {
			t.Fatalf("partial q4 snapshot evicted resident LLM: %v", llm.unloadedIDs())
		}
	})

	t.Run("P1_1_PartialQ8PlusManagedQ4FallsBackToManagedQ4WithoutEviction", func(t *testing.T) {
		modelBase := t.TempDir()
		q4Dir := seedManagedMFluxWeights(t, modelBase, PresetFlux2Klein4BID, "mflux-community/flux2-klein-4b-mflux-q4", "4")
		hfHub := t.TempDir()
		partialQ8 := filepath.Join(hfHub, "models--mflux-community--flux2-klein-4b-mflux-q8", "snapshots", "partialq8")
		if err := os.MkdirAll(filepath.Join(partialQ8, "transformer"), 0o700); err != nil {
			t.Fatalf("mkdir partial q8: %v", err)
		}
		writeSyntheticSafetensorsFile(t, filepath.Join(partialQ8, "transformer", "0.safetensors"), map[string]any{"quantization_level": "8"})
		argsFile := filepath.Join(t.TempDir(), "args.json")

		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "resident-10g-llm", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(10.0), State: "loaded"},
			},
		}
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 32 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm,
		})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
				"HF_HUB_CACHE=" + hfHub,
			}),
			RuntimeProbe:   healthyV025,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		res, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "skip partial q8 and use managed q4",
		})
		if genErr != nil {
			t.Fatalf("Generate failed: %v", genErr)
		}
		if res.Quantization != MFluxQuantTierQ4 || len(llm.unloadedIDs()) != 0 {
			t.Fatalf("expected managed q4 coexistence with 0 unload, got quant=%s unloaded=%v", res.Quantization, llm.unloadedIDs())
		}
		rawArgs, _ := os.ReadFile(argsFile)
		var gotArgs []string
		_ = json.Unmarshal(rawArgs, &gotArgs)
		if !slices.Contains(gotArgs, q4Dir) {
			t.Fatalf("expected CLI to bind managed q4 dir %s, got %v", q4Dir, gotArgs)
		}
	})

	t.Run("P1_1_MissingIndexedShardAndWrongPinnedRevisionFailBeforeAcquire", func(t *testing.T) {
		// 1. Missing indexed shard in transformer component.
		hfHub := t.TempDir()
		snapDir := seedCompleteHFHubSnapshot(t, hfHub, "mflux-community/flux2-klein-4b-mflux-q4", "indexedrev", "4", false)
		indexJSON := `{"weight_map":{"a":"0.safetensors","b":"1.safetensors"}}`
		if err := os.WriteFile(filepath.Join(snapDir, "transformer", "model.safetensors.index.json"), []byte(indexJSON), 0o600); err != nil {
			t.Fatalf("write shard index: %v", err)
		}

		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "resident-10g-llm", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(10.0), State: "loaded"},
			},
		}
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 32 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm,
		})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: t.TempDir(),
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HF_HUB_CACHE=" + hfHub,
			}),
			RuntimeProbe:   healthyV025,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		if _, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:        PresetFlux2Klein4BID,
			Prompt:       "missing shard must fail pre-lease",
			Quantization: "q4",
		}); !errors.Is(genErr, ErrMFluxLocalWeightsUnavailable) {
			t.Fatalf("expected ErrMFluxLocalWeightsUnavailable for missing indexed shard, got %v", genErr)
		}
		if len(llm.unloadedIDs()) != 0 {
			t.Fatalf("missing indexed shard evicted LLM: %v", llm.unloadedIDs())
		}

		// 2. Upstream black-forest-labs/FLUX.2-klein-4B at wrong commit (not e7b7dc27...).
		seedCompleteHFHubSnapshot(t, hfHub, "black-forest-labs/FLUX.2-klein-4B", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", "", false)
		if _, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:        PresetFlux2Klein4BID,
			Prompt:       "wrong commit explicit bf16",
			Quantization: "bf16",
		}); !errors.Is(genErr, ErrMFluxLocalWeightsUnavailable) {
			t.Fatalf("expected ErrMFluxLocalWeightsUnavailable for wrong pinned commit, got %v", genErr)
		}
		if len(llm.unloadedIDs()) != 0 {
			t.Fatalf("wrong pinned commit evicted LLM: %v", llm.unloadedIDs())
		}

		// 3. Seeding exact pinned commit succeeds.
		seedCompleteHFHubSnapshot(t, hfHub, "black-forest-labs/FLUX.2-klein-4B", "e7b7dc27f91deacad38e78976d1f2b499d76a294", "", false)
		resPinned, pinnedErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:        PresetFlux2Klein4BID,
			Prompt:       "exact pinned commit bf16",
			Quantization: "bf16",
		})
		if pinnedErr != nil {
			t.Fatalf("exact pinned commit bf16 failed: %v", pinnedErr)
		}
		if resPinned.Quantization != MFluxQuantTierBF16 {
			t.Fatalf("expected bf16, got %+v", resPinned)
		}
	})

	t.Run("P1_2_XDGCachePrecedenceAndDivergentHomeLayouts", func(t *testing.T) {
		// Clear ambient HF override vars so HOME vs XDG_CACHE_HOME precedence is tested cleanly.
		t.Setenv("HF_HUB_CACHE", "")
		t.Setenv("HUGGINGFACE_HUB_CACHE", "")
		t.Setenv("HF_HOME", "")
		t.Setenv("XDG_CACHE_HOME", "")

		// Layout A: Complete q4 snapshot ONLY in XDG_CACHE_HOME/huggingface/hub; HOME is empty.
		emptyHome := t.TempDir()
		xdgRoot := t.TempDir()
		xdgHub := filepath.Join(xdgRoot, "huggingface", "hub")
		seedCompleteHFHubSnapshot(t, xdgHub, "mflux-community/flux2-klein-4b-mflux-q4", "xdgcomplete1", "4", true)
		cacheProbeFile := filepath.Join(t.TempDir(), "child_hf_cache.txt")

		arbA := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		adapterA, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: t.TempDir(),
			Arbiter:      arbA,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"LINGER_TEST_HF_CACHE_PROBE_FILE=" + cacheProbeFile,
				"HOME=" + emptyHome,
				"XDG_CACHE_HOME=" + xdgRoot,
			}),
			RuntimeProbe:   healthyV025,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter XDG layout A: %v", err)
		}
		defer func() { _ = adapterA.Close(context.Background()) }()

		if _, genErr := adapterA.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "xdg cache complete q4",
		}); genErr != nil {
			t.Fatalf("Generate with complete XDG_CACHE_HOME snapshot failed: %v", genErr)
		}
		gotChildCache, readErr := os.ReadFile(cacheProbeFile)
		if readErr != nil || filepath.Clean(strings.TrimSpace(string(gotChildCache))) != filepath.Clean(xdgHub) {
			t.Fatalf("child HF_HUB_CACHE = %q (err=%v), want %q", string(gotChildCache), readErr, xdgHub)
		}

		// Layout B: Complete q4 snapshot ONLY in HOME/.cache/huggingface/hub; XDG_CACHE_HOME is empty.
		populatedHome := t.TempDir()
		homeHub := filepath.Join(populatedHome, ".cache", "huggingface", "hub")
		seedCompleteHFHubSnapshot(t, homeHub, "mflux-community/flux2-klein-4b-mflux-q4", "homeonly1", "4", true)
		emptyXDG := t.TempDir()

		llmB := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
			},
		}
		arbB := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llmB,
		})
		adapterB, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: t.TempDir(),
			Arbiter:      arbB,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HOME=" + populatedHome,
				"XDG_CACHE_HOME=" + emptyXDG,
			}),
			RuntimeProbe:   healthyV025,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter XDG layout B: %v", err)
		}
		defer func() { _ = adapterB.Close(context.Background()) }()

		if _, genErr := adapterB.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "home-only snapshot with empty XDG must fail before Acquire",
		}); !errors.Is(genErr, ErrMFluxLocalWeightsUnavailable) {
			t.Fatalf("expected ErrMFluxLocalWeightsUnavailable when XDG_CACHE_HOME is empty, got %v", genErr)
		}
		if len(llmB.unloadedIDs()) != 0 {
			t.Fatalf("divergent HOME vs empty XDG evicted resident LLM: %v", llmB.unloadedIDs())
		}
	})

	t.Run("P2_4_LegacyV024PricesManagedQ4BeforeConversionSpikeOrClamp", func(t *testing.T) {
		// Case 1: 24 GiB, mflux 0.24.0, ONLY managed q4 installed.
		modelBase := t.TempDir()
		q4Dir := seedManagedMFluxWeights(t, modelBase, PresetFlux2Klein4BID, "mflux-community/flux2-klein-4b-mflux-q4", "4")
		emptyHF := t.TempDir()
		argsFile := filepath.Join(t.TempDir(), "args.json")

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
				"HF_HUB_CACHE=" + emptyHF,
			}),
			RuntimeProbe:   healthyV024,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter 0.24 q4-only: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		resExplicit, err := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:        PresetFlux2Klein4BID,
			Prompt:       "explicit q4 on 0.24 with managed q4",
			Quantization: "q4",
		})
		if err != nil {
			t.Fatalf("0.24 explicit q4 with managed q4 failed: %v", err)
		}
		if resExplicit.Quantization != MFluxQuantTierQ4 || resExplicit.QuantizationClamped {
			t.Fatalf("0.24 explicit q4 must select unclamped managed q4, got %+v", resExplicit)
		}

		// Case 2: Dual-source (managed q4 + cached upstream pinned commit).
		// Both auto and explicit q4 must select 10.5 GiB managed q4, NOT 12.5 GiB q3 conversion.
		seedCompleteHFHubSnapshot(t, emptyHF, "black-forest-labs/FLUX.2-klein-4B", "e7b7dc27f91deacad38e78976d1f2b499d76a294", "", false)
		for _, quant := range []string{"", "q4"} {
			resDual, dualErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:        PresetFlux2Klein4BID,
				Prompt:       "dual source 0.24 selects managed q4",
				Quantization: quant,
			})
			if dualErr != nil {
				t.Fatalf("0.24 dual source quant=%q failed: %v", quant, dualErr)
			}
			if resDual.Quantization != MFluxQuantTierQ4 || resDual.QuantizationClamped || !resDual.PrequantizedFastPath {
				t.Fatalf("0.24 dual source quant=%q displaced managed q4: %+v", quant, resDual)
			}
			rawArgs, _ := os.ReadFile(argsFile)
			var gotArgs []string
			_ = json.Unmarshal(rawArgs, &gotArgs)
			if !slices.Contains(gotArgs, q4Dir) || slices.Contains(gotArgs, "-q") {
				t.Fatalf("0.24 dual source quant=%q did not invoke managed q4 dir %s: %v", quant, q4Dir, gotArgs)
			}
		}

		// Case 3: No weights installed, explicit q4 on 0.24 preserves "q4" in failure diagnostic.
		noWeightsAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: t.TempDir(),
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HF_HUB_CACHE=" + t.TempDir(),
			}),
			RuntimeProbe:   healthyV024,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter 0.24 no-weights: %v", err)
		}
		defer func() { _ = noWeightsAdapter.Close(context.Background()) }()

		_, missErr := noWeightsAdapter.Generate(t.Context(), ImageGenerateRequest{
			Model:        PresetFlux2Klein4BID,
			Prompt:       "missing explicit q4 diagnostic",
			Quantization: "q4",
		})
		if !errors.Is(missErr, ErrMFluxLocalWeightsUnavailable) || !strings.Contains(missErr.Error(), "requested q4") {
			t.Fatalf("expected ErrMFluxLocalWeightsUnavailable preserving original 'requested q4', got %v", missErr)
		}
	})

	t.Run("P2_5_HubPrecisionConflictQ8InsideQ4RepoRejectedInStatusAndAdmission", func(t *testing.T) {
		hfHub := t.TempDir()
		seedCompleteHFHubSnapshot(t, hfHub, "mflux-community/flux2-klein-4b-mflux-q4", "conflictq8", "8", false)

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
			BinaryPath:   exe,
			ModelBaseDir: t.TempDir(),
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HF_HUB_CACHE=" + hfHub,
			}),
			RuntimeProbe:   healthyV025,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter Hub conflict: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		st := adapter.Status()
		fluxCap := st.Capabilities.PresetCapabilities[PresetFlux2Klein4BID]
		if slices.Contains(fluxCap.InstalledQuantTiers, MFluxQuantTierQ4) || fluxCap.EffectiveQuantTier != "" {
			t.Fatalf("q4-named Hub snapshot with q8 metadata must not publish as q4 in Status(): %+v", fluxCap)
		}

		_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "hub q4 repo containing q8 metadata must be rejected",
		})
		if !errors.Is(genErr, ErrMFluxLocalWeightsUnavailable) {
			t.Fatalf("expected ErrMFluxLocalWeightsUnavailable for q4 repo with q8 metadata, got %v", genErr)
		}
		if len(llm.unloadedIDs()) != 0 {
			t.Fatalf("precision-conflicting Hub snapshot evicted resident LLM: %v", llm.unloadedIDs())
		}

		// Cross-component precision mismatch (vae=q8 while transformer/text_encoder=q4) must also be rejected.
		hfMixed := t.TempDir()
		mixedSnap := seedCompleteHFHubSnapshot(t, hfMixed, "mflux-community/flux2-klein-4b-mflux-q4", "mixedcomp", "4", false)
		writeSyntheticSafetensorsFile(t, filepath.Join(mixedSnap, "vae", "0.safetensors"), map[string]any{"quantization_level": "8"})
		if hasCachedHFRepoSnapshot(hfMixed, "mflux-community/flux2-klein-4b-mflux-q4") {
			t.Fatal("Hub snapshot with vae=q8 vs transformer=q4 must be rejected")
		}
	})

	t.Run("P2_6_UnconfirmedAttachedPeerReservesConservativeBoundOrDeclines", func(t *testing.T) {
		var peerHits atomic.Int32
		var observedActiveBytes atomic.Uint64
		var activeArb *MemoryArbiter
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			peerHits.Add(1)
			if activeArb != nil {
				observedActiveBytes.Store(activeArb.Status().ActiveMultimodalBytes)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data":         []map[string]string{{"b64_json": base64.StdEncoding.EncodeToString(tinyPNG)}},
				"quantization": "bf16",
			})
		}))
		defer srv.Close()

		// 1. On 24 GiB (14.2 GiB avail), unconfirmed attached peer for FLUX.2 has conservative
		//    bf16 bound of 20.5 GiB -> MUST be declined BEFORE hitting peer or evicting LLM.
		llm24 := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
			},
		}
		arb24 := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
			LLM:                  llm24,
		})
		activeArb = arb24
		unconfirmed24, err := NewMFluxAdapter(MFluxConfig{
			BaseURL:      srv.URL,
			HTTPClient:   srv.Client(),
			Arbiter:      arb24,
			RuntimeProbe: healthyV025,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter unconfirmed 24GiB: %v", err)
		}
		_, genErr := unconfirmed24.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "unconfirmed peer on 24GiB must not reserve discounted 10.5GiB",
		})
		if genErr == nil {
			t.Fatalf("unconfirmed attached peer on 24GiB succeeded (observed active=%d bytes), want budget refusal", observedActiveBytes.Load())
		}
		if peerHits.Load() != 0 || len(llm24.unloadedIDs()) != 0 {
			t.Fatalf("declined unconfirmed attached request hit peer (%d) or evicted LLM (%v)", peerHits.Load(), llm24.unloadedIDs())
		}

		// 2. On 32 GiB (20.7 GiB avail), unconfirmed attached peer for FLUX.2 reserves full
		//    conservative bf16 bound (20.5 GiB) sampled INSIDE the peer handler.
		arb32 := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 32 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		activeArb = arb32
		unconfirmed32, err := NewMFluxAdapter(MFluxConfig{
			BaseURL:      srv.URL,
			HTTPClient:   srv.Client(),
			Arbiter:      arb32,
			RuntimeProbe: healthyV025,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter unconfirmed 32GiB: %v", err)
		}
		if _, err := unconfirmed32.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "unconfirmed peer on 32GiB reserves conservative 20.5GiB",
		}); err != nil {
			t.Fatalf("unconfirmed attached peer on 32GiB failed: %v", err)
		}
		wantBF16 := (20 * giB) + (512 << 20)
		if observedActiveBytes.Load() != wantBF16 {
			t.Fatalf("active multimodal reservation inside peer handler = %d, want conservative bf16 %d", observedActiveBytes.Load(), wantBF16)
		}

		// 3. Confirmed fixed-tier q4 pre-quantized attached peer on 24 GiB reserves 10.5 GiB
		//    (sampled inside handler) and warns if peer replies with higher-cost bf16 anyway.
		observedActiveBytes.Store(0)
		activeArb = arb24
		confirmedFixed24, err := NewMFluxAdapter(MFluxConfig{
			BaseURL:    srv.URL,
			HTTPClient: srv.Client(),
			Arbiter:    arb24,
			RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
				return MFluxRuntimeProbe{
					MFluxVersion:                 "0.25.0",
					PythonVersion:                "3.12.8",
					PillowVersion:                "13.0.0",
					Source:                       "injected",
					ConfirmedQuantTier:           MFluxQuantTierQ4,
					SupportsPrequantizedFastPath: true,
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter confirmed fixed 24GiB: %v", err)
		}
		resFixed, fixedErr := confirmedFixed24.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "confirmed fixed q4 peer reserves 10.5GiB",
		})
		if fixedErr != nil {
			t.Fatalf("confirmed fixed q4 peer on 24GiB failed: %v", fixedErr)
		}
		wantQ4 := (10 * giB) + (512 << 20)
		if observedActiveBytes.Load() != wantQ4 {
			t.Fatalf("confirmed fixed q4 reservation inside handler = %d, want %d", observedActiveBytes.Load(), wantQ4)
		}
		if resFixed.QuantizationWarning == "" {
			t.Fatalf("expected mismatch warning when fixed-q4 peer reported bf16, got %+v", resFixed)
		}

		// 4. Confirmed per-request quantization peer on 24 GiB with explicit q3 reserves
		//    12.5 GiB (8.5 + 4.0 conversion spike) when prequantized is unconfirmed, or
		//    8.5 GiB when prequantized is confirmed, verified inside the peer handler.
		for _, tc := range []struct {
			name     string
			prequant bool
			wantPeak uint64
		}{
			{name: "q3_with_conversion_spike", prequant: false, wantPeak: (12 * giB) + (512 << 20)},
			{name: "q3_prequantized", prequant: true, wantPeak: (8 * giB) + (512 << 20)},
		} {
			observedActiveBytes.Store(0)
			perReqAdapter, perReqErr := NewMFluxAdapter(MFluxConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
				Arbiter:    arb24,
				RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
					return MFluxRuntimeProbe{
						MFluxVersion:                 "0.25.0",
						PythonVersion:                "3.12.8",
						PillowVersion:                "13.0.0",
						Source:                       "injected",
						SupportsRequestQuantization:  true,
						SupportsPrequantizedFastPath: tc.prequant,
					}, nil
				},
			})
			if perReqErr != nil {
				t.Fatalf("NewMFluxAdapter %s: %v", tc.name, perReqErr)
			}
			resQ3, q3Err := perReqAdapter.Generate(t.Context(), ImageGenerateRequest{
				Model:        PresetFlux2Klein4BID,
				Prompt:       "explicit q3 reservation check",
				Quantization: "q3",
			})
			if q3Err != nil {
				t.Fatalf("%s Generate failed: %v", tc.name, q3Err)
			}
			if observedActiveBytes.Load() != tc.wantPeak {
				t.Fatalf("%s active reservation = %d, want %d", tc.name, observedActiveBytes.Load(), tc.wantPeak)
			}
			if !strings.Contains(resQ3.QuantizationWarning, "instead of requested q3") {
				t.Fatalf("%s expected mismatch warning for bf16 reply, got %+v", tc.name, resQ3)
			}
		}
	})

	t.Run("P3_8_EditStatusIncludesReferenceOverheadAtBoundary", func(t *testing.T) {
		modelBase := t.TempDir()
		seedManagedMFluxWeights(t, modelBase, PresetFlux2Klein4BID+"-q8", "mflux-community/flux2-klein-4b-mflux-q8", "8")
		seedManagedMFluxWeights(t, modelBase, PresetFlux2Klein4BID+"-q4", "mflux-community/flux2-klein-4b-mflux-q4", "4")
		emptyHF := t.TempDir()

		// 32 GiB host, 16 GiB safe budget, 1.3 GiB pinned -> 14.7 GiB available:
		// - generation q8 = 14.5 GiB <= 14.7 GiB -> effective_quant_tier = q8
		// - edit q8 = 14.5 + 0.5 = 15.0 GiB > 14.7 GiB -> clamps to q4 (11.0 GiB <= 14.7 GiB)
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 32 * giB,
			SafeBudgetBytes:      16 * giB,
			PinnedBytes:          DefaultPinnedReserveBytes,
		})
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: modelBase,
			Arbiter:      arb,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_MFLUX_HELPER=1",
				"HF_HUB_CACHE=" + emptyHF,
			}),
			RuntimeProbe:   healthyV025,
			RequestTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter edit boundary: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		st := adapter.Status()
		genCap := st.Capabilities.PresetCapabilities[PresetFlux2Klein4BID]
		editCap := st.Capabilities.PresetCapabilities[PresetFlux2Klein4BID+":edit"]
		if genCap.EffectiveQuantTier != MFluxQuantTierQ8 {
			t.Fatalf("generation effective_quant_tier = %q, want q8", genCap.EffectiveQuantTier)
		}
		if editCap.EffectiveQuantTier != MFluxQuantTierQ4 {
			t.Fatalf("edit effective_quant_tier = %q, want q4 (14.5 + 0.5 GiB ref exceeds 14.7 GiB)", editCap.EffectiveQuantTier)
		}

		resEdit, editErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:               PresetFlux2Klein4BID,
			Prompt:              "boundary edit parity",
			ReferenceImageBytes: tinyPNG,
		})
		if editErr != nil {
			t.Fatalf("Generate edit at boundary failed: %v", editErr)
		}
		if resEdit.Quantization != editCap.EffectiveQuantTier {
			t.Fatalf("edit Generate quant=%q disagrees with edit Status effective_quant_tier=%q", resEdit.Quantization, editCap.EffectiveQuantTier)
		}
		if genCap.RuntimeInstalled == nil || !*genCap.RuntimeInstalled || genCap.OfflineReady == nil || !*genCap.OfflineReady {
			t.Fatalf("expected runtime_installed=true and offline_ready=true with installed weights, got %+v", genCap)
		}

		// Empty-cache fixture must distinguish runtime_installed/security_floor_ok from offline_ready=false.
		emptyAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   exe,
			ModelBaseDir: t.TempDir(),
			Arbiter:      arb,
			Env:          withFakeGoRaceSlice([]string{"LINGER_TEST_MFLUX_HELPER=1", "HF_HUB_CACHE=" + t.TempDir()}),
			RuntimeProbe: healthyV025,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter empty cache status: %v", err)
		}
		defer func() { _ = emptyAdapter.Close(context.Background()) }()
		emptySt := emptyAdapter.Status()
		emptyCap := emptySt.Capabilities.PresetCapabilities[PresetFlux2Klein4BID]
		if emptyCap.RuntimeInstalled == nil || !*emptyCap.RuntimeInstalled || emptyCap.SecurityFloorOK == nil || !*emptyCap.SecurityFloorOK {
			t.Fatalf("expected runtime_installed=true and security_floor_ok=true on empty cache, got %+v", emptyCap)
		}
		if emptyCap.OfflineReady == nil || *emptyCap.OfflineReady || emptyCap.EffectiveQuantTier != "" {
			t.Fatalf("expected offline_ready=false and empty effective_quant_tier on empty cache, got %+v", emptyCap)
		}
	})
}
