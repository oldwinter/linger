package multimodal

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestMFluxSecurityVersionParsingAndComparison(t *testing.T) {
	t.Parallel()

	valid := []struct {
		raw       string
		wantMaj   int
		wantMin   int
		wantPatch int
	}{
		{"0.25.0", 0, 25, 0},
		{"v0.25.0", 0, 25, 0},
		{"v.0.25.0", 0, 25, 0},
		{"3.11", 3, 11, 0},
		{"3.11.0", 3, 11, 0},
		{"13.0.0", 13, 0, 0},
		{"13.0.0.post1", 13, 0, 0},
		{"13.0.0rc1", 13, 0, 0},
		{"0.25.0.dev1", 0, 25, 0},
		{"12.1.1+local.1", 12, 1, 1},
	}
	for _, tc := range valid {
		v, ok := ParseMFluxVersion(tc.raw)
		if !ok {
			t.Fatalf("ParseMFluxVersion(%q) = false, want true", tc.raw)
		}
		if v.Major != tc.wantMaj || v.Minor != tc.wantMin || v.Patch != tc.wantPatch {
			t.Fatalf("ParseMFluxVersion(%q) = %+v, want %d.%d.%d", tc.raw, v, tc.wantMaj, tc.wantMin, tc.wantPatch)
		}
	}

	invalid := []string{
		"",
		"   ",
		"abc",
		"/Users/alice/secret/path",
		"13.0.0\n",
		"13.0.0\x00",
		"13..0",
		"13.0.0+bad/meta",
		"13.0.0 weird",
		strings.Repeat("1", 130),
	}
	for _, raw := range invalid {
		if _, ok := ParseMFluxVersion(raw); ok {
			t.Fatalf("ParseMFluxVersion(%q) = true, want false", raw)
		}
	}

	// Ordering invariants: dev < prerelease < final < post.
	ordered := []struct {
		lower  string
		higher string
	}{
		{"0.24.0", "0.25.0.dev1"},
		{"0.25.0.dev1", "0.25.0rc1"},
		{"0.25.0rc1", "0.25.0"},
		{"12.1.1", "13.0.0.dev0"},
		{"13.0.0.dev0", "13.0.0a1"},
		{"13.0.0a1", "13.0.0b1"},
		{"13.0.0b1", "13.0.0rc1"},
		{"13.0.0rc1", "13.0.0"},
		{"13.0.0", "13.0.0.post1"},
		{"3.10.14", "3.11.0rc1"},
		{"3.11.0rc1", "3.11.0"},
	}
	for _, pair := range ordered {
		a, okA := ParseMFluxVersion(pair.lower)
		b, okB := ParseMFluxVersion(pair.higher)
		if !okA || !okB {
			t.Fatalf("failed parsing pair (%q, %q)", pair.lower, pair.higher)
		}
		if a.Compare(b) >= 0 {
			t.Fatalf("expected %q < %q, got Compare=%d", pair.lower, pair.higher, a.Compare(b))
		}
		if b.Compare(a) <= 0 {
			t.Fatalf("expected %q > %q, got Compare=%d", pair.higher, pair.lower, b.Compare(a))
		}
	}

	if ok, parsed := VersionAtLeast("3.11", MinMFluxPythonVersion); !parsed || !ok {
		t.Fatalf("VersionAtLeast(3.11, %s) = (%v, %v), want (true, true)", MinMFluxPythonVersion, ok, parsed)
	}
	if ok, parsed := VersionAtLeast("13.0.0rc1", MinMFluxPillowVersion); !parsed || ok {
		t.Fatalf("VersionAtLeast(13.0.0rc1, %s) = (%v, %v), want (false, true)", MinMFluxPillowVersion, ok, parsed)
	}
}

func TestMFluxPillowAndPythonSecurityFloorEvaluation(t *testing.T) {
	t.Parallel()

	t.Run("pillow_12_1_1_blocked_for_ghsa", func(t *testing.T) {
		t.Parallel()
		st := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
			MFluxVersion:  "0.25.0",
			PythonVersion: "3.12.8",
			PillowVersion: "12.1.1",
			Source:        "injected",
		}, true)
		if st.OK || !st.PillowVulnerable || st.PillowFloorOK || !st.PythonFloorOK || !st.MFluxV025Capable {
			t.Fatalf("unexpected pillow 12.1.1 floor status: %+v", st)
		}
		if st.Reason != ReasonMFluxPillowVulnerable {
			t.Fatalf("reason = %q, want %q", st.Reason, ReasonMFluxPillowVulnerable)
		}
		err := st.SecurityFloorError()
		if !errors.Is(err, ErrMFluxSecurityFloorBlocked) || !errors.Is(err, ErrMFluxPillowVulnerable) {
			t.Fatalf("unexpected floor error: %v", err)
		}
		var floorErr *MFluxSecurityFloorError
		if !errors.As(err, &floorErr) || floorErr.Code != CodeImageSecurityFloorBlocked || floorErr.AdvisoryID != MFluxPillowAdvisoryID {
			t.Fatalf("unexpected structured error: %+v", floorErr)
		}
	})

	t.Run("pillow_prerelease_13_0_0rc1_fails_closed", func(t *testing.T) {
		t.Parallel()
		st := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
			MFluxVersion:  "0.25.0",
			PythonVersion: "3.12.8",
			PillowVersion: "13.0.0rc1",
		}, true)
		if st.OK || !st.PillowVulnerable || st.Reason != ReasonMFluxPillowVulnerable {
			t.Fatalf("expected prerelease Pillow 13.0.0rc1 blocked, got %+v", st)
		}
	})

	t.Run("python_3_10_14_blocked", func(t *testing.T) {
		t.Parallel()
		st := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
			MFluxVersion:  "0.25.0",
			PythonVersion: "3.10.14",
			PillowVersion: "13.0.0",
		}, true)
		if st.OK || st.PythonFloorOK || !st.PillowFloorOK || st.PillowVulnerable {
			t.Fatalf("unexpected python 3.10.14 floor status: %+v", st)
		}
		if st.Reason != ReasonMFluxPythonTooOld {
			t.Fatalf("reason = %q, want %q", st.Reason, ReasonMFluxPythonTooOld)
		}
		err := st.SecurityFloorError()
		if !errors.Is(err, ErrMFluxSecurityFloorBlocked) || !errors.Is(err, ErrMFluxPythonTooOld) {
			t.Fatalf("unexpected python floor error: %v", err)
		}
	})

	t.Run("compliant_runtime_passes_and_detects_v025", func(t *testing.T) {
		t.Parallel()
		st := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
			MFluxVersion:  "0.25.0",
			PythonVersion: "3.11.0",
			PillowVersion: "13.0.0",
		}, true)
		if !st.OK || !st.Verified || !st.PythonFloorOK || !st.PillowFloorOK || st.PillowVulnerable || !st.MFluxV025Capable || st.Reason != "" {
			t.Fatalf("expected compliant floor status, got %+v", st)
		}
		if err := st.SecurityFloorError(); err != nil {
			t.Fatalf("expected nil SecurityFloorError, got %v", err)
		}
	})

	t.Run("mflux_0_24_0_with_compliant_python_and_pillow_passes_floor_not_v025", func(t *testing.T) {
		t.Parallel()
		st := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
			MFluxVersion:  "0.24.0",
			PythonVersion: "3.12.8",
			PillowVersion: "13.0.0",
		}, true)
		if !st.OK || st.MFluxV025Capable {
			t.Fatalf("expected OK=true and MFluxV025Capable=false for mflux 0.24.0, got %+v", st)
		}
	})

	t.Run("unverified_and_partial_probes_fail_closed_in_strict_mode", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name  string
			probe MFluxRuntimeProbe
		}{
			{"empty", MFluxRuntimeProbe{}},
			{"mflux_only", MFluxRuntimeProbe{MFluxVersion: "0.25.0"}},
			{"python_only", MFluxRuntimeProbe{PythonVersion: "3.12.8"}},
			{"pillow_only", MFluxRuntimeProbe{PillowVersion: "13.0.0"}},
		} {
			st := EvaluateMFluxSecurityFloor(tc.probe, true)
			if st.OK || st.Reason != ReasonMFluxRuntimeUnverified {
				t.Fatalf("%s: expected fail-closed runtime_unverified, got %+v", tc.name, st)
			}
			if !errors.Is(st.SecurityFloorError(), ErrMFluxSecurityFloorBlocked) {
				t.Fatalf("%s: expected ErrMFluxSecurityFloorBlocked, got %v", tc.name, st.SecurityFloorError())
			}
		}
	})

	t.Run("malformed_version_fails_closed_without_echoing_paths", func(t *testing.T) {
		t.Parallel()
		secretPath := "/Users/alice/private/secret.txt"
		st := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
			MFluxVersion:  secretPath,
			PythonVersion: "3.12.8",
			PillowVersion: secretPath,
		}, false)
		if st.OK || st.Reason != ReasonMFluxRuntimeUnverified {
			t.Fatalf("expected malformed pillow version to fail closed, got %+v", st)
		}
		errMsg := st.SecurityFloorError().Error()
		if strings.Contains(errMsg, secretPath) || strings.Contains(st.PillowVersion, secretPath) || strings.Contains(st.MFluxVersion, secretPath) {
			t.Fatalf("malformed probe leaked raw path: status=%+v err=%q", st, errMsg)
		}
	})

	t.Run("conservative_pillow_version_picks_lower", func(t *testing.T) {
		t.Parallel()
		if got := selectConservativePillowVersion("12.1.1", "13.0.0"); got != "12.1.1" {
			t.Fatalf("selectConservativePillowVersion(12.1.1, 13.0.0) = %q, want 12.1.1", got)
		}
		if got := selectConservativePillowVersion("13.1.0", "12.1.0"); got != "12.1.0" {
			t.Fatalf("selectConservativePillowVersion(13.1.0, 12.1.0) = %q, want 12.1.0", got)
		}
		if got := selectConservativePillowVersion("13.0.0", ""); got != "13.0.0" {
			t.Fatalf("selectConservativePillowVersion(13.0.0, empty) = %q, want 13.0.0", got)
		}
		if got := selectConservativePillowVersion("", "13.0.0"); got != "13.0.0" {
			t.Fatalf("selectConservativePillowVersion(empty, 13.0.0) = %q, want 13.0.0", got)
		}
	})
}

func TestMFluxSecurityFloorRefusesBeforeArbiterAcquireNoLLMEviction(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name         string
		probe        MFluxRuntimeProbe
		probeErr     error
		wantSentinel error
	}{
		{
			name: "pillow_12_1_1_vulnerable",
			probe: MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "12.1.1",
				Source:        "injected",
			},
			wantSentinel: ErrMFluxPillowVulnerable,
		},
		{
			name: "pillow_13_0_0rc1_prerelease",
			probe: MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0rc1",
				Source:        "injected",
			},
			wantSentinel: ErrMFluxPillowVulnerable,
		},
		{
			name: "python_3_10_14_too_old",
			probe: MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.10.14",
				PillowVersion: "13.0.0",
				Source:        "injected",
			},
			wantSentinel: ErrMFluxPythonTooOld,
		},
		{
			name:         "unverified_empty_probe",
			probe:        MFluxRuntimeProbe{Source: "unknown"},
			wantSentinel: ErrMFluxSecurityFloorBlocked,
		},
		{
			name:         "probe_error_fail_closed",
			probeErr:     errors.New("probe subprocess failed"),
			wantSentinel: ErrMFluxSecurityFloorBlocked,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			markerFile := filepath.Join(t.TempDir(), "should_never_run")
			stubBin := filepath.Join(t.TempDir(), MFluxFlux2CLI)
			script := "#!/bin/sh\ntouch " + markerFile + "\nexit 0\n"
			if runtime.GOOS == "windows" {
				stubBin += ".cmd"
				script = "@echo off\r\nexit /b 0\r\n"
			}
			if err := os.WriteFile(stubBin, []byte(script), 0o700); err != nil {
				t.Fatalf("write stub binary: %v", err)
			}

			llm := &fakeLLMController{
				models: []LoadedModelInfo{
					{ID: "resident-20b-llm", Engine: "omlx", MemoryBytes: 14 << 30, State: "loaded"},
				},
			}
			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 << 30,
				PinnedBytes:          DefaultPinnedReserveBytes,
				LLM:                  llm,
			})
			defer arb.Close()

			adapter, err := NewMFluxAdapter(MFluxConfig{
				BinaryPath:                   stubBin,
				Arbiter:                      arb,
				RequireVerifiedSecurityFloor: true,
				RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
					return tc.probe, tc.probeErr
				},
			})
			if err != nil {
				t.Fatalf("NewMFluxAdapter: %v", err)
			}
			defer func() { _ = adapter.Close(context.Background()) }()

			// 1. Text-to-image generation MUST fail closed before Acquire().
			_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "blocked generation must not evict resident LLM",
			})
			if !errors.Is(genErr, ErrMFluxSecurityFloorBlocked) || !errors.Is(genErr, tc.wantSentinel) {
				t.Fatalf("Generate err = %v, want ErrMFluxSecurityFloorBlocked + %v", genErr, tc.wantSentinel)
			}

			// 2. Image edit MUST ALSO fail closed before Acquire().
			_, editErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:               PresetFlux2Klein4BID,
				Prompt:              "blocked edit must not evict resident LLM",
				ReferenceImageBytes: tinyPNG,
			})
			if !errors.Is(editErr, ErrMFluxSecurityFloorBlocked) || !errors.Is(editErr, tc.wantSentinel) {
				t.Fatalf("Generate(edit) err = %v, want ErrMFluxSecurityFloorBlocked + %v", editErr, tc.wantSentinel)
			}

			if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
				t.Fatalf("security floor refusal evicted resident LLM(s) %v, want 0 evictions", unloaded)
			}
			if _, statErr := os.Stat(markerFile); statErr == nil {
				t.Fatalf("blocked stub binary executed unexpectedly")
			}
		})
	}
}

func TestMFluxV025CompliantStatusAndEditOverheadParity(t *testing.T) {
	t.Parallel()

	presets := BuiltinImagePresets()
	if len(presets) != 4 {
		t.Fatalf("BuiltinImagePresets len = %d, want 4 (flux2-klein-4b, z-image-turbo, qwen-image-2.1, iris-3b)", len(presets))
	}
	flux2, ok := LookupImagePreset(PresetFlux2Klein4BID)
	if !ok {
		t.Fatal("missing flux2-klein-4b preset")
	}
	const wantBasePeak = uint64((10 << 30) + (512 << 20)) // 10.5 GiB
	const wantEditPeak = uint64(11 << 30)                 // 11.0 GiB (+0.5 GiB)
	if flux2.EstimatedPeakBytes != wantBasePeak || flux2.EstimatedEditPeakBytes != wantEditPeak {
		t.Fatalf("flux2 peak = (%d, edit=%d), want (%d, %d)",
			flux2.EstimatedPeakBytes, flux2.EstimatedEditPeakBytes, wantBasePeak, wantEditPeak)
	}
	gotGenEst, err := EstimateImagePeakBytes(flux2, ImageGenerateRequest{
		Width: flux2.DefaultWidth, Height: flux2.DefaultHeight, Steps: flux2.DefaultSteps,
	})
	if err != nil || gotGenEst != wantBasePeak {
		t.Fatalf("EstimateImagePeakBytes(gen) = (%d, %v), want %d", gotGenEst, err, wantBasePeak)
	}
	gotEditEst, err := EstimateImagePeakBytes(flux2, ImageGenerateRequest{
		Width: flux2.DefaultWidth, Height: flux2.DefaultHeight, Steps: flux2.DefaultSteps,
		ReferenceImageBytes: tinyPNG,
	})
	if err != nil || gotEditEst != wantEditPeak {
		t.Fatalf("EstimateImagePeakBytes(edit) = (%d, %v), want %d", gotEditEst, err, wantEditPeak)
	}

	binDir := t.TempDir()
	bins := map[string]string{
		MFluxFlux2CLI:       filepath.Join(binDir, MFluxFlux2CLI),
		MFluxFlux2EditCLI:   filepath.Join(binDir, MFluxFlux2EditCLI),
		MFluxZImageTurboCLI: filepath.Join(binDir, MFluxZImageTurboCLI),
	}
	for _, p := range bins {
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write stub %s: %v", p, err)
		}
	}

	adapter, err := NewMFluxAdapter(MFluxConfig{
		LookPath: func(file string) (string, error) {
			if p, found := bins[file]; found {
				return p, nil
			}
			return "", errors.New("not found")
		},
		RequireVerifiedSecurityFloor: true,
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
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	st := adapter.Status()
	if !st.Installed || st.SecurityFloorOK == nil || !*st.SecurityFloorOK || st.SecurityFloorReason != "" {
		t.Fatalf("unexpected compliant status: %+v", st)
	}
	if st.PythonVersion != "3.12.8" || st.PillowVersion != "13.0.0" || st.MFluxVersion != "0.25.0" {
		t.Fatalf("unexpected probed versions: py=%q pil=%q mflux=%q", st.PythonVersion, st.PillowVersion, st.MFluxVersion)
	}
	if st.MFluxV025Capable == nil || !*st.MFluxV025Capable {
		t.Fatalf("expected mflux_v025_capable=true, got %v", st.MFluxV025Capable)
	}
	if st.PillowVulnerable == nil || *st.PillowVulnerable {
		t.Fatalf("expected pillow_vulnerable=false, got %v", st.PillowVulnerable)
	}
	if st.Capabilities == nil {
		t.Fatal("expected non-nil capabilities")
	}
	genCap := st.Capabilities.PresetCapabilities[PresetFlux2Klein4BID]
	editCap := st.Capabilities.PresetCapabilities[PresetFlux2Klein4BID+":edit"]
	if genCap.EstimatedPeakBytes != wantBasePeak || editCap.EstimatedPeakBytes != wantEditPeak {
		t.Fatalf("status peak parity mismatch: gen=%d edit=%d, want (%d, %d)",
			genCap.EstimatedPeakBytes, editCap.EstimatedPeakBytes, wantBasePeak, wantEditPeak)
	}

	// Verify mixed-version entrypoints omit ambiguous aggregate versions and fail closed.
	mixed, err := NewMFluxAdapter(MFluxConfig{
		LookPath: func(file string) (string, error) {
			if p, found := bins[file]; found {
				return p, nil
			}
			return "", errors.New("not found")
		},
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(_ context.Context, bin string) (MFluxRuntimeProbe, error) {
			if strings.HasSuffix(bin, MFluxZImageTurboCLI) {
				return MFluxRuntimeProbe{
					MFluxVersion:  "0.24.0",
					PythonVersion: "3.12.8",
					PillowVersion: "12.1.1",
				}, nil
			}
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter mixed: %v", err)
	}
	defer func() { _ = mixed.Close(context.Background()) }()

	mixedSt := mixed.Status()
	if mixedSt.SecurityFloorOK == nil || *mixedSt.SecurityFloorOK {
		t.Fatalf("expected mixed status security_floor_ok=false, got %+v", mixedSt)
	}
	if mixedSt.SecurityFloorReason != ReasonMFluxPillowVulnerable {
		t.Fatalf("mixed security_floor_reason = %q, want %q", mixedSt.SecurityFloorReason, ReasonMFluxPillowVulnerable)
	}
	if mixedSt.MFluxVersion != "" || mixedSt.MFluxV025Capable != nil {
		t.Fatalf("expected ambiguous mixed aggregate mflux_version/mflux_v025_capable omitted, got ver=%q v025=%v",
			mixedSt.MFluxVersion, mixedSt.MFluxV025Capable)
	}
	fluxCap := mixedSt.Capabilities.PresetCapabilities[PresetFlux2Klein4BID]
	zCap := mixedSt.Capabilities.PresetCapabilities[PresetZImageTurboID]
	if fluxCap.SecurityFloorOK == nil || !*fluxCap.SecurityFloorOK || fluxCap.MFluxV025Capable == nil || !*fluxCap.MFluxV025Capable {
		t.Fatalf("expected flux2 preset compliant + v025 capable, got %+v", fluxCap)
	}
	if zCap.SecurityFloorOK == nil || *zCap.SecurityFloorOK || zCap.MFluxV025Capable == nil || *zCap.MFluxV025Capable {
		t.Fatalf("expected z-image preset blocked + not v025 capable, got %+v", zCap)
	}
}

func TestMFluxSecurityAttachedPeerUnaffectedAndOmitsLocalFloor(t *testing.T) {
	t.Parallel()

	var observedActiveBytes []uint64
	var arb *MemoryArbiter
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if arb != nil {
			observedActiveBytes = append(observedActiveBytes, arb.Status().ActiveMultimodalBytes)
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(tinyPNG)
	}))
	defer srv.Close()

	arb = NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		PinnedBytes:          DefaultPinnedReserveBytes,
	})
	defer arb.Close()

	// Even with RequireVerifiedSecurityFloor=true and NO local Python/RuntimeProbe,
	// an attached remote BaseURL peer works normally and preserves full memory reservation.
	adapter, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:                      srv.URL,
		HTTPClient:                   srv.Client(),
		Arbiter:                      arb,
		RequireVerifiedSecurityFloor: true,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter attached: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	st := adapter.Status()
	if !st.Installed || !st.Attached {
		t.Fatalf("expected attached status installed=true attached=true, got %+v", st)
	}
	if st.SecurityFloorOK != nil || st.SecurityFloorReason != "" || st.MFluxV025Capable != nil || st.PillowVulnerable != nil {
		t.Fatalf("attached peer without local subprocess must omit local floor fields, got %+v", st)
	}
	if st.Capabilities == nil || st.Capabilities.PresetCapabilities[PresetFlux2Klein4BID+":edit"].EstimatedPeakBytes != 11<<30 {
		t.Fatalf("attached status missing +0.5 GiB edit estimate parity: %+v", st.Capabilities)
	}

	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "attached generation",
	}); err != nil {
		t.Fatalf("attached Generate failed: %v", err)
	}
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:               PresetFlux2Klein4BID,
		Prompt:              "attached edit",
		ReferenceImageBytes: tinyPNG,
	}); err != nil {
		t.Fatalf("attached Edit failed: %v", err)
	}
	if len(observedActiveBytes) != 2 ||
		observedActiveBytes[0] != (10<<30)+(512<<20) ||
		observedActiveBytes[1] != 11<<30 {
		t.Fatalf("attached peer memory reservations = %v, want [%d, %d] (no attached discounting)",
			observedActiveBytes, uint64((10<<30)+(512<<20)), uint64(11<<30))
	}
}

func TestMFluxSecurityRealSubprocessProbeManifestCacheAndTimeout(t *testing.T) {
	t.Parallel()

	t.Run("managed_manifest_fast_path_and_invalidation", func(t *testing.T) {
		t.Parallel()
		engineRoot := filepath.Join(t.TempDir(), "multimodal", "mflux")
		binDir := filepath.Join(engineRoot, "venv", "bin")
		if err := os.MkdirAll(binDir, 0o700); err != nil {
			t.Fatalf("mkdir binDir: %v", err)
		}
		binPath := filepath.Join(binDir, MFluxFlux2CLI)
		if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write stub binary: %v", err)
		}
		manifestPath := filepath.Join(engineRoot, ".installed.json")
		writeManifest := func(pillowVer string) {
			raw, _ := json.Marshal(map[string]any{
				"engine_id":      "mflux",
				"version":        "0.25.0",
				"python_version": "3.12.8",
				"pillow_version": pillowVer,
			})
			if err := os.WriteFile(manifestPath, raw, 0o600); err != nil {
				t.Fatalf("write manifest: %v", err)
			}
		}
		writeManifest("12.1.1")

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:                   binPath,
			RequireVerifiedSecurityFloor: true,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		st1 := adapter.Status()
		if st1.SecurityFloorOK == nil || *st1.SecurityFloorOK || st1.PillowVersion != "12.1.1" {
			t.Fatalf("initial manifest status = %+v, want blocked pillow=12.1.1", st1)
		}

		// Updating .installed.json must invalidate the probe cache immediately
		// even when the binary mtime/size is unchanged.
		writeManifest("13.0.0")
		st2 := adapter.Status()
		if st2.SecurityFloorOK == nil || !*st2.SecurityFloorOK || st2.PillowVersion != "13.0.0" {
			t.Fatalf("refreshed manifest status = %+v, want ok pillow=13.0.0", st2)
		}
	})

	if runtime.GOOS == "windows" {
		return
	}

	t.Run("symlinked_script_shebang_uses_isolated_flag_and_conservative_pillow", func(t *testing.T) {
		t.Parallel()
		tmp := t.TempDir()
		argsLog := filepath.Join(tmp, "py_args.txt")
		fakePy := filepath.Join(tmp, "python3")
		fakePyScript := "#!/bin/sh\n" +
			"printf '%s\\n' \"$@\" > \"" + argsLog + "\"\n" +
			"printf '{\"python\":\"3.10.14\",\"mflux\":\"0.25.0\",\"pillow_attr\":\"12.1.1\",\"pillow_meta\":\"13.0.0\"}\\n'\n"
		if err := os.WriteFile(fakePy, []byte(fakePyScript), 0o700); err != nil {
			t.Fatalf("write fake python3: %v", err)
		}
		toolDir := filepath.Join(tmp, "tools", "mflux", "bin")
		if err := os.MkdirAll(toolDir, 0o700); err != nil {
			t.Fatalf("mkdir toolDir: %v", err)
		}
		realCLI := filepath.Join(toolDir, MFluxFlux2CLI)
		if err := os.WriteFile(realCLI, []byte("#!"+fakePy+"\nprint('ok')\n"), 0o700); err != nil {
			t.Fatalf("write real CLI: %v", err)
		}
		linkBinDir := filepath.Join(tmp, "userbin")
		if err := os.MkdirAll(linkBinDir, 0o700); err != nil {
			t.Fatalf("mkdir linkBinDir: %v", err)
		}
		symlinkCLI := filepath.Join(linkBinDir, MFluxFlux2CLI)
		if err := os.Symlink(realCLI, symlinkCLI); err != nil {
			t.Fatalf("symlink CLI: %v", err)
		}

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:                   symlinkCLI,
			RequireVerifiedSecurityFloor: true,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		st := adapter.Status()
		if st.SecurityFloorOK == nil || *st.SecurityFloorOK {
			t.Fatalf("expected symlinked vulnerable script blocked, got %+v", st)
		}
		if st.PythonVersion != "3.10.14" || st.PillowVersion != "12.1.1" || st.MFluxVersion != "0.25.0" {
			t.Fatalf("expected conservative versions (py=3.10.14, pil=12.1.1, mflux=0.25.0), got py=%q pil=%q mflux=%q",
				st.PythonVersion, st.PillowVersion, st.MFluxVersion)
		}
		if st.SecurityFloorReason != ReasonMFluxPillowVulnerable {
			t.Fatalf("reason = %q, want %q", st.SecurityFloorReason, ReasonMFluxPillowVulnerable)
		}
		argsRaw, err := os.ReadFile(argsLog)
		if err != nil {
			t.Fatalf("read python args log: %v", err)
		}
		if !bytes.Contains(argsRaw, []byte("-I\n")) || bytes.Contains(argsRaw, []byte("-P\n")) {
			t.Fatalf("expected -I isolation flag (compatible with Python 3.10) without -P, got %q", string(argsRaw))
		}
	})

	t.Run("probe_timeout_fails_closed_without_poisoning_cache", func(t *testing.T) {
		t.Parallel()
		tmp := t.TempDir()
		hangFlag := filepath.Join(tmp, "hang")
		if err := os.WriteFile(hangFlag, []byte("1"), 0o600); err != nil {
			t.Fatalf("write hangFlag: %v", err)
		}
		fakePy := filepath.Join(tmp, "python3")
		fakePyScript := "#!/bin/sh\n" +
			"if [ -f \"" + hangFlag + "\" ]; then sleep 5; exit 0; fi\n" +
			"printf '{\"python\":\"3.12.8\",\"mflux\":\"0.25.0\",\"pillow_attr\":\"13.0.0\",\"pillow_meta\":\"13.0.0\"}\\n'\n"
		if err := os.WriteFile(fakePy, []byte(fakePyScript), 0o700); err != nil {
			t.Fatalf("write fake python3: %v", err)
		}
		cliPath := filepath.Join(tmp, MFluxFlux2CLI)
		if err := os.WriteFile(cliPath, []byte("#!"+fakePy+"\n"), 0o700); err != nil {
			t.Fatalf("write cliPath: %v", err)
		}

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:                   cliPath,
			ProbeTimeout:                 1500 * time.Millisecond,
			RequireVerifiedSecurityFloor: true,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		start := time.Now()
		_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "timed out probe",
		})
		if !errors.Is(genErr, ErrMFluxSecurityFloorBlocked) {
			t.Fatalf("hanging probe err = %v, want ErrMFluxSecurityFloorBlocked", genErr)
		}
		if elapsed := time.Since(start); elapsed > 3*time.Second {
			t.Fatalf("hanging probe took %v, want bounded timeout", elapsed)
		}

		// After the transient hang resolves, probe MUST NOT be stuck in cache.
		if err := os.Remove(hangFlag); err != nil {
			t.Fatalf("remove hangFlag: %v", err)
		}
		st := adapter.Status()
		if st.SecurityFloorOK == nil || !*st.SecurityFloorOK || st.PillowVersion != "13.0.0" {
			t.Fatalf("expected recovery after transient probe timeout, got %+v", st)
		}
	})

	t.Run("symlinked_manifest_is_ignored", func(t *testing.T) {
		t.Parallel()
		tmp := t.TempDir()
		engineRoot := filepath.Join(tmp, "multimodal", "mflux")
		binDir := filepath.Join(engineRoot, "venv", "bin")
		if err := os.MkdirAll(binDir, 0o700); err != nil {
			t.Fatalf("mkdir binDir: %v", err)
		}
		binPath := filepath.Join(binDir, MFluxFlux2CLI)
		if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write stub: %v", err)
		}
		outsideManifest := filepath.Join(tmp, "outside.json")
		if err := os.WriteFile(outsideManifest, []byte(`{"version":"0.25.0","python_version":"3.12.8","pillow_version":"13.0.0"}`), 0o600); err != nil {
			t.Fatalf("write outsideManifest: %v", err)
		}
		if err := os.Symlink(outsideManifest, filepath.Join(engineRoot, ".installed.json")); err != nil {
			t.Fatalf("symlink manifest: %v", err)
		}

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:                   binPath,
			RequireVerifiedSecurityFloor: true,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		st := adapter.Status()
		if st.SecurityFloorOK == nil || *st.SecurityFloorOK || st.SecurityFloorReason != ReasonMFluxRuntimeUnverified {
			t.Fatalf("symlinked manifest must be rejected fail-closed, got %+v", st)
		}
	})
}

func TestMFluxSecurityBrokenManagedLauncherRefusesWithoutLLMEviction(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		return
	}

	missingPython := filepath.Join(t.TempDir(), ".mflux.tmp-removed", "venv", "bin", "python")
	cases := []struct {
		name   string
		script string
	}{
		{
			name:   "stale_direct_staging_shebang",
			script: "#!" + missingPython + "\nprint('should never run')\n",
		},
		{
			name: "stale_sh_exec_staging_wrapper",
			script: "#!/bin/sh\n" +
				"'''exec' '" + missingPython + "' \"$0\" \"$@\"\n" +
				"' '''\n" +
				"print('should never run')\n",
		},
		{
			name: "relocatable_wrapper_missing_sibling_python",
			script: "#!/bin/sh\n" +
				"'''exec' \"$(dirname -- \"$(realpath -- \"$0\")\")\"/'python' \"$0\" \"$@\"\n" +
				"' '''\n" +
				"print('should never run')\n",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			engineRoot := filepath.Join(t.TempDir(), "multimodal", "mflux")
			binDir := filepath.Join(engineRoot, "venv", "bin")
			if err := os.MkdirAll(binDir, 0o700); err != nil {
				t.Fatalf("mkdir binDir: %v", err)
			}
			for _, name := range []string{MFluxFlux2CLI, MFluxFlux2EditCLI, MFluxZImageTurboCLI} {
				if err := os.WriteFile(filepath.Join(binDir, name), []byte(tc.script), 0o700); err != nil {
					t.Fatalf("write launcher %s: %v", name, err)
				}
			}
			manifestRaw, _ := json.Marshal(map[string]any{
				"engine_id":      "mflux",
				"version":        "0.25.0",
				"python_version": "3.12.8",
				"pillow_version": "13.0.0",
			})
			if err := os.WriteFile(filepath.Join(engineRoot, ".installed.json"), manifestRaw, 0o600); err != nil {
				t.Fatalf("write manifest: %v", err)
			}

			llm := &fakeLLMController{
				models: []LoadedModelInfo{
					{ID: "resident-20b-llm", Engine: "omlx", MemoryBytes: 14 << 30, State: "loaded"},
				},
			}
			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 << 30,
				PinnedBytes:          DefaultPinnedReserveBytes,
				LLM:                  llm,
			})
			defer arb.Close()

			adapter, err := NewMFluxAdapter(MFluxConfig{
				ExtraPathDirs:                []string{binDir},
				Arbiter:                      arb,
				RequireVerifiedSecurityFloor: true,
			})
			if err != nil {
				t.Fatalf("NewMFluxAdapter: %v", err)
			}
			defer func() { _ = adapter.Close(context.Background()) }()

			st := adapter.Status()
			if st.SecurityFloorOK == nil || *st.SecurityFloorOK || st.SecurityFloorReason != ReasonMFluxRuntimeUnverified {
				t.Fatalf("%s: expected broken launcher status security_floor_ok=false reason=%q, got %+v",
					tc.name, ReasonMFluxRuntimeUnverified, st)
			}

			_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "broken managed launcher generate",
			})
			if !errors.Is(genErr, ErrMFluxSecurityFloorBlocked) {
				t.Fatalf("%s: Generate err = %v, want ErrMFluxSecurityFloorBlocked", tc.name, genErr)
			}
			_, editErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:               PresetFlux2Klein4BID,
				Prompt:              "broken managed launcher edit",
				ReferenceImageBytes: tinyPNG,
			})
			if !errors.Is(editErr, ErrMFluxSecurityFloorBlocked) {
				t.Fatalf("%s: Generate(edit) err = %v, want ErrMFluxSecurityFloorBlocked", tc.name, editErr)
			}
			if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
				t.Fatalf("%s: broken managed launcher evicted resident LLM %v, want 0", tc.name, unloaded)
			}
		})
	}
}

func TestMFluxSecurityStatusDeduplicatesSinglePathTimeoutProbe(t *testing.T) {
	t.Parallel()

	stubBin := filepath.Join(t.TempDir(), MFluxFlux2CLI)
	if runtime.GOOS == "windows" {
		stubBin += ".exe"
	}
	if err := os.WriteFile(stubBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write stub binary: %v", err)
	}

	var calls atomic.Int32
	var shouldHang atomic.Bool
	shouldHang.Store(true)

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:                   stubBin,
		ProbeTimeout:                 30 * time.Millisecond,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(ctx context.Context, _ string) (MFluxRuntimeProbe, error) {
			calls.Add(1)
			if shouldHang.Load() {
				<-ctx.Done()
				return MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
			}
			return MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	st1 := adapter.Status()
	if st1.SecurityFloorOK == nil || *st1.SecurityFloorOK {
		t.Fatalf("expected timed-out status blocked, got %+v", st1)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("single-binary Status() called RuntimeProbe %d times on timeout, want 1", got)
	}

	// Next request must still retry and succeed once the transient timeout clears.
	shouldHang.Store(false)
	st2 := adapter.Status()
	if st2.SecurityFloorOK == nil || !*st2.SecurityFloorOK || st2.PillowVersion != "13.0.0" {
		t.Fatalf("expected recovery on next Status(), got %+v", st2)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("total RuntimeProbe calls after recovery = %d, want 2", got)
	}
}

func TestMFluxSecurityRawVersionValidationParity(t *testing.T) {
	t.Parallel()

	malformedSamples := []string{
		"13.0.0\n",
		"13.0.0\r",
		"13.0.0\t",
		" 13.0.0",
		"13.0.0 ",
		"13.0.0\v",
		"13.0.0\f",
		"13.0\n.0",
		"   ",
	}
	for _, raw := range malformedSamples {
		if _, ok := ParseMFluxVersion(raw); ok {
			t.Fatalf("ParseMFluxVersion(%q) = true, want false", raw)
		}
		for _, strict := range []bool{true, false} {
			stPil := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.11.0",
				PillowVersion: raw,
			}, strict)
			if stPil.Verified || stPil.OK || stPil.Reason != ReasonMFluxRuntimeUnverified {
				t.Fatalf("EvaluateMFluxSecurityFloor(pillow=%q, strict=%v) = %+v, want Verified=false OK=false reason=%q",
					raw, strict, stPil, ReasonMFluxRuntimeUnverified)
			}
			stPy := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: raw,
				PillowVersion: "13.0.0",
			}, strict)
			if stPy.Verified || stPy.OK || stPy.Reason != ReasonMFluxRuntimeUnverified {
				t.Fatalf("EvaluateMFluxSecurityFloor(python=%q, strict=%v) = %+v, want Verified=false OK=false reason=%q",
					raw, strict, stPy, ReasonMFluxRuntimeUnverified)
			}
			stMF := EvaluateMFluxSecurityFloor(MFluxRuntimeProbe{
				MFluxVersion:  raw,
				PythonVersion: "3.11.0",
				PillowVersion: "13.0.0",
			}, strict)
			if stMF.Verified || stMF.OK || stMF.Reason != ReasonMFluxRuntimeUnverified || stMF.MFluxVersion != "" {
				t.Fatalf("EvaluateMFluxSecurityFloor(mflux=%q, strict=%v) = %+v, want Verified=false OK=false reason=%q",
					raw, strict, stMF, ReasonMFluxRuntimeUnverified)
			}
		}
	}

	// Manifest reader must NOT trim trailing newline or spaces from decoded JSON fields.
	engineRoot := filepath.Join(t.TempDir(), "multimodal", "mflux")
	binDir := filepath.Join(engineRoot, "venv", "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatalf("mkdir binDir: %v", err)
	}
	binName := MFluxFlux2CLI
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	binPath := filepath.Join(binDir, binName)
	if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write stub binary: %v", err)
	}
	manifestRaw, _ := json.Marshal(map[string]any{
		"engine_id":      "mflux",
		"version":        "0.25.0",
		"python_version": "3.11.0",
		"pillow_version": "13.0.0\n",
	})
	if err := os.WriteFile(filepath.Join(engineRoot, ".installed.json"), manifestRaw, 0o600); err != nil {
		t.Fatalf("write manifest: %v", err)
	}
	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:                   binPath,
		RequireVerifiedSecurityFloor: true,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()
	manifestSt := adapter.Status()
	if manifestSt.SecurityFloorOK == nil || *manifestSt.SecurityFloorOK || manifestSt.SecurityFloorReason != ReasonMFluxRuntimeUnverified {
		t.Fatalf("manifest with trailing newline pillow_version must fail closed, got %+v", manifestSt)
	}

	if runtime.GOOS == "windows" {
		return
	}

	// Subprocess reader must strip only stdout framing newline, NOT decoded JSON field control chars (\n, \r).
	for _, tc := range []struct {
		name        string
		escapedAttr string
	}{
		{name: "trailing_lf", escapedAttr: `13.0.0\\n`},
		{name: "trailing_cr", escapedAttr: `13.0.0\\r`},
	} {
		tmp := t.TempDir()
		fakePy := filepath.Join(tmp, "python3")
		fakePyScript := "#!/bin/sh\n" +
			"printf '{\"python\":\"3.11.0\",\"mflux\":\"0.25.0\",\"pillow_attr\":\"" + tc.escapedAttr + "\",\"pillow_meta\":\"13.0.0\"}\\n'\n"
		if err := os.WriteFile(fakePy, []byte(fakePyScript), 0o700); err != nil {
			t.Fatalf("%s: write fake python: %v", tc.name, err)
		}
		cliPath := filepath.Join(tmp, MFluxFlux2CLI)
		if err := os.WriteFile(cliPath, []byte("#!"+fakePy+"\n"), 0o700); err != nil {
			t.Fatalf("%s: write cliPath: %v", tc.name, err)
		}
		subAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:                   cliPath,
			RequireVerifiedSecurityFloor: true,
		})
		if err != nil {
			t.Fatalf("%s: NewMFluxAdapter subprocess: %v", tc.name, err)
		}
		subSt := subAdapter.Status()
		_ = subAdapter.Close(context.Background())
		if subSt.SecurityFloorOK == nil || *subSt.SecurityFloorOK || subSt.SecurityFloorReason != ReasonMFluxRuntimeUnverified {
			t.Fatalf("%s: subprocess JSON with control char pillow_attr must fail closed, got %+v", tc.name, subSt)
		}
	}
}

func TestMFluxSecurityStatusContextCancellationAndRelocatableLiveProbe(t *testing.T) {
	t.Parallel()

	t.Run("status_context_stops_on_pre_canceled_and_mid_listing_cancellation", func(t *testing.T) {
		t.Parallel()
		binDir := t.TempDir()
		bins := map[string]string{
			MFluxFlux2CLI:       filepath.Join(binDir, MFluxFlux2CLI),
			MFluxFlux2EditCLI:   filepath.Join(binDir, MFluxFlux2EditCLI),
			MFluxZImageTurboCLI: filepath.Join(binDir, MFluxZImageTurboCLI),
		}
		for _, p := range bins {
			if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
				t.Fatalf("write stub %s: %v", p, err)
			}
		}

		var calls atomic.Int32
		var lookPathCalls atomic.Int32
		var lookupsAtCancel atomic.Int32
		var cancelFn atomic.Pointer[context.CancelFunc]
		adapter, err := NewMFluxAdapter(MFluxConfig{
			LookPath: func(file string) (string, error) {
				lookPathCalls.Add(1)
				if p, found := bins[file]; found {
					return p, nil
				}
				return "", errors.New("not found")
			},
			ProbeTimeout:                 2 * time.Second,
			RequireVerifiedSecurityFloor: true,
			RuntimeProbe: func(ctx context.Context, _ string) (MFluxRuntimeProbe, error) {
				calls.Add(1)
				lookupsAtCancel.Store(lookPathCalls.Load())
				if fn := cancelFn.Load(); fn != nil {
					(*fn)()
				}
				<-ctx.Done()
				return MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		// 1. Pre-canceled context starts 0 probes and 0 LookPath calls.
		preCanceled, cancelPre := context.WithCancel(context.Background())
		cancelPre()
		_ = adapter.StatusContext(preCanceled)
		if got := calls.Load(); got != 0 {
			t.Fatalf("pre-canceled StatusContext started %d probes, want 0", got)
		}
		if got := lookPathCalls.Load(); got != 0 {
			t.Fatalf("pre-canceled StatusContext performed %d LookPath calls, want 0", got)
		}

		// 2. Context canceled during probe 1 stops immediately without resolving or probing bins 2 or 3.
		midCtx, cancelMid := context.WithCancel(context.Background())
		defer cancelMid()
		cancelFn.Store(&cancelMid)
		st := adapter.StatusContext(midCtx)
		if st.SecurityFloorOK == nil || *st.SecurityFloorOK {
			t.Fatalf("expected canceled StatusContext fail-closed, got %+v", st)
		}
		if got := calls.Load(); got != 1 {
			t.Fatalf("mid-listing canceled StatusContext started %d probes across 3 distinct bins, want 1", got)
		}
		if afterCancel := lookPathCalls.Load() - lookupsAtCancel.Load(); afterCancel != 0 {
			t.Fatalf("mid-listing canceled StatusContext performed %d LookPath calls after cancel (total=%d), want 0",
				afterCancel, lookPathCalls.Load())
		}
	})

	if runtime.GOOS == "windows" {
		return
	}

	t.Run("relocatable_sh_exec_wrapper_live_probes_sibling_python_without_manifest", func(t *testing.T) {
		t.Parallel()
		tmp := t.TempDir()
		binDir := filepath.Join(tmp, "dir with spaces", "venv", "bin")
		if err := os.MkdirAll(binDir, 0o700); err != nil {
			t.Fatalf("mkdir binDir: %v", err)
		}
		fakePy := filepath.Join(binDir, "python")
		fakePyScript := "#!/bin/sh\n" +
			"printf '{\"python\":\"3.12.8\",\"mflux\":\"0.25.0\",\"pillow_attr\":\"13.0.0\",\"pillow_meta\":\"13.0.0\"}\\n'\n"
		if err := os.WriteFile(fakePy, []byte(fakePyScript), 0o700); err != nil {
			t.Fatalf("write fake python: %v", err)
		}
		cliPath := filepath.Join(binDir, MFluxFlux2CLI)
		relocWrapper := "#!/bin/sh\n" +
			"'''exec' \"$(dirname -- \"$(realpath -- \"$0\" 2>/dev/null || readlink -f -- \"$0\" 2>/dev/null || printf '%s' \"$0\")\")/python\" \"$0\" \"$@\"\n" +
			"' '''\n" +
			"print('ok')\n"
		if err := os.WriteFile(cliPath, []byte(relocWrapper), 0o700); err != nil {
			t.Fatalf("write relocatable wrapper: %v", err)
		}

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:                   cliPath,
			RequireVerifiedSecurityFloor: true,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		st := adapter.Status()
		if st.SecurityFloorOK == nil || !*st.SecurityFloorOK {
			t.Fatalf("expected relocatable wrapper live probe ok, got %+v", st)
		}
		if st.PythonVersion != "3.12.8" || st.PillowVersion != "13.0.0" || st.MFluxVersion != "0.25.0" {
			t.Fatalf("unexpected live-probed versions: py=%q pil=%q mflux=%q",
				st.PythonVersion, st.PillowVersion, st.MFluxVersion)
		}
	})
}

func TestMFluxSecurityConcurrentProbeIsolationNoCrossRequest503(t *testing.T) {
	t.Parallel()

	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	t.Run("z_image_timeout_does_not_fail_concurrent_healthy_flux", func(t *testing.T) {
		t.Parallel()
		stubDir := t.TempDir()
		zBin := filepath.Join(stubDir, MFluxZImageTurboCLI)
		if runtime.GOOS == "windows" {
			zBin += ".exe"
		}
		if err := os.WriteFile(zBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write z-image stub: %v", err)
		}

		bins := map[string]string{
			MFluxFlux2CLI:       selfExe,
			MFluxZImageTurboCLI: zBin,
		}

		zProbeStarted := make(chan struct{})
		var markZStarted sync.Once

		adapter, err := NewMFluxAdapter(MFluxConfig{
			LookPath: func(file string) (string, error) {
				if p, ok := bins[file]; ok {
					return p, nil
				}
				return "", errors.New("not found")
			},
			Env:                          withFakeGoRaceSlice([]string{"LINGER_TEST_MFLUX_HELPER=1"}),
			ProbeTimeout:                 150 * time.Millisecond,
			RequireVerifiedSecurityFloor: true,
			RuntimeProbe: func(ctx context.Context, bin string) (MFluxRuntimeProbe, error) {
				if filepath.Clean(bin) == filepath.Clean(zBin) {
					markZStarted.Do(func() { close(zProbeStarted) })
					<-ctx.Done()
					return MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
				}
				return MFluxRuntimeProbe{
					MFluxVersion:  "0.25.0",
					PythonVersion: "3.12.8",
					PillowVersion: "13.0.0",
					Source:        "injected",
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		var wg sync.WaitGroup
		var zErr error
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, zErr = adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:  PresetZImageTurboID,
				Prompt: "timed out z-image request",
			})
		}()

		// Wait until Z-Image's slow probe is actively in flight before launching
		// concurrent Flux generation and StatusContext calls.
		select {
		case <-zProbeStarted:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for z-image probe to start")
		}

		var fluxRes ImageGenerateResult
		var fluxErr error
		var st MFluxStatus
		wg.Add(2)
		go func() {
			defer wg.Done()
			fluxRes, fluxErr = adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "healthy concurrent flux request",
			})
		}()
		go func() {
			defer wg.Done()
			st = adapter.StatusContext(t.Context())
		}()

		wg.Wait()

		if !errors.Is(zErr, ErrMFluxSecurityFloorBlocked) {
			t.Fatalf("z-image Generate err = %v, want ErrMFluxSecurityFloorBlocked", zErr)
		}
		if fluxErr != nil {
			t.Fatalf("concurrent healthy Flux Generate failed unexpectedly: %v", fluxErr)
		}
		if fluxRes.ContentType != "image/png" || fluxRes.SizeBytes != len(tinyPNG) {
			t.Fatalf("unexpected Flux result: contentType=%q size=%d", fluxRes.ContentType, fluxRes.SizeBytes)
		}
		if st.Capabilities == nil {
			t.Fatal("expected non-nil status capabilities")
		}
		fluxCap := st.Capabilities.PresetCapabilities[PresetFlux2Klein4BID]
		zCap := st.Capabilities.PresetCapabilities[PresetZImageTurboID]
		if fluxCap.SecurityFloorOK == nil || !*fluxCap.SecurityFloorOK {
			t.Fatalf("expected Flux preset security_floor_ok=true during concurrent Z-Image timeout, got %+v", fluxCap)
		}
		if zCap.SecurityFloorOK == nil || *zCap.SecurityFloorOK {
			t.Fatalf("expected Z-Image preset security_floor_ok=false on timeout, got %+v", zCap)
		}
	})

	t.Run("overlapping_same_binary_timeout_does_not_fail_concurrent_healthy_flux", func(t *testing.T) {
		t.Parallel()
		stubDir := t.TempDir()
		zBin := filepath.Join(stubDir, MFluxZImageTurboCLI)
		if runtime.GOOS == "windows" {
			zBin += ".exe"
		}
		if err := os.WriteFile(zBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write z-image stub: %v", err)
		}

		bins := map[string]string{
			MFluxFlux2CLI:       selfExe,
			MFluxZImageTurboCLI: zBin,
		}

		var fluxProbeCalls atomic.Int32
		req1TimedOut := make(chan struct{})
		releaseReq1 := make(chan struct{})

		adapter, err := NewMFluxAdapter(MFluxConfig{
			LookPath: func(file string) (string, error) {
				if p, ok := bins[file]; ok {
					return p, nil
				}
				return "", errors.New("not found")
			},
			Env:                          withFakeGoRaceSlice([]string{"LINGER_TEST_MFLUX_HELPER=1"}),
			ProbeTimeout:                 80 * time.Millisecond,
			RequireVerifiedSecurityFloor: true,
			RuntimeProbe: func(ctx context.Context, bin string) (MFluxRuntimeProbe, error) {
				if filepath.Clean(bin) == filepath.Clean(selfExe) && fluxProbeCalls.Add(1) == 1 {
					<-ctx.Done()
					return MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
				}
				return MFluxRuntimeProbe{
					MFluxVersion:  "0.25.0",
					PythonVersion: "3.12.8",
					PillowVersion: "13.0.0",
					Source:        "injected",
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		// Simulate two distinct concurrent HTTP requests on the exact same
		// http.Server and local listener address: Request 1 times out on the
		// Flux binary during status inspection and stays active while Request 2
		// runs healthy Flux generation.
		sharedSrv := &http.Server{ReadHeaderTimeout: time.Second}
		sharedAddr := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 19999}
		baseCtx := context.WithValue(t.Context(), http.ServerContextKey, sharedSrv)
		baseCtx = context.WithValue(baseCtx, http.LocalAddrContextKey, sharedAddr)

		req1Ctx, cancelReq1 := context.WithCancel(baseCtx)
		defer cancelReq1()
		req2Ctx, cancelReq2 := context.WithCancel(baseCtx)
		defer cancelReq2()

		var req1WG sync.WaitGroup
		req1WG.Add(1)
		go func() {
			defer req1WG.Done()
			st1 := adapter.StatusContext(req1Ctx)
			if st1.SecurityFloorOK == nil || *st1.SecurityFloorOK {
				t.Errorf("request 1 expected timed-out status blocked, got %+v", st1)
			}
			_ = adapter.StatusContext(req1Ctx)
			close(req1TimedOut)
			<-releaseReq1
		}()

		select {
		case <-req1TimedOut:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for request 1 status timeout")
		}

		res, genErr := adapter.Generate(req2Ctx, ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "independent request 2 must not inherit request 1 timeout",
		})
		close(releaseReq1)
		req1WG.Wait()

		if genErr != nil {
			t.Fatalf("request 2 healthy Flux Generate inherited request 1 failure: %v", genErr)
		}
		if res.ContentType != "image/png" || res.SizeBytes != len(tinyPNG) {
			t.Fatalf("unexpected request 2 result: contentType=%q size=%d", res.ContentType, res.SizeBytes)
		}
	})

	if runtime.GOOS == "windows" {
		return
	}

	t.Run("real_subprocess_transient_error_and_z_image_timeout_never_poison_flux", func(t *testing.T) {
		t.Parallel()
		// Keep launcher shebang paths comfortably under macOS's 127-byte kernel #! limit.
		tmp, err := os.MkdirTemp("", "mfiso-")
		if err != nil {
			t.Fatalf("os.MkdirTemp: %v", err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(tmp) })
		pngSrc := filepath.Join(tmp, "out.png")
		if err := os.WriteFile(pngSrc, tinyPNG, 0o600); err != nil {
			t.Fatalf("write pngSrc: %v", err)
		}

		fluxDir := filepath.Join(tmp, "flux")
		zDir := filepath.Join(tmp, "zimage")
		if err := os.MkdirAll(fluxDir, 0o700); err != nil {
			t.Fatalf("mkdir fluxDir: %v", err)
		}
		if err := os.MkdirAll(zDir, 0o700); err != nil {
			t.Fatalf("mkdir zDir: %v", err)
		}
		failOnceFlag := filepath.Join(tmp, "fail_once")
		if err := os.WriteFile(failOnceFlag, []byte("1"), 0o600); err != nil {
			t.Fatalf("write failOnceFlag: %v", err)
		}
		fluxPy := filepath.Join(fluxDir, "python3")
		fluxPyScript := "#!/bin/sh\n" +
			"if [ \"$1\" = \"-I\" ]; then\n" +
			"  if [ -f \"" + failOnceFlag + "\" ]; then exit 1; fi\n" +
			"  printf '{\"python\":\"3.12.8\",\"mflux\":\"0.25.0\",\"pillow_attr\":\"13.0.0\",\"pillow_meta\":\"13.0.0\"}\\n'\n" +
			"  exit 0\n" +
			"fi\n" +
			"out=\"\"\n" +
			"while [ $# -gt 0 ]; do\n" +
			"  if [ \"$1\" = \"--output\" ]; then shift; out=\"$1\"; break; fi\n" +
			"  shift\n" +
			"done\n" +
			"cp \"$LINGER_TEST_OUT_PNG\" \"$out\"\n"
		if err := os.WriteFile(fluxPy, []byte(fluxPyScript), 0o700); err != nil {
			t.Fatalf("write fluxPy: %v", err)
		}
		fluxBin := filepath.Join(fluxDir, MFluxFlux2CLI)
		fluxLauncher := "#!/bin/sh\n'''exec' '" + fluxPy + "' \"$0\" \"$@\"\n' '''\n"
		if err := os.WriteFile(fluxBin, []byte(fluxLauncher), 0o700); err != nil {
			t.Fatalf("write fluxBin: %v", err)
		}

		zStartedMarker := filepath.Join(tmp, "z_started")
		zPy := filepath.Join(zDir, "python3")
		zPyScript := "#!/bin/sh\n" +
			"printf '1' > \"" + zStartedMarker + "\"\n" +
			"sleep 5\n" +
			"exit 0\n"
		if err := os.WriteFile(zPy, []byte(zPyScript), 0o700); err != nil {
			t.Fatalf("write zPy: %v", err)
		}
		zBin := filepath.Join(zDir, MFluxZImageTurboCLI)
		zLauncher := "#!/bin/sh\n'''exec' '" + zPy + "' \"$0\" \"$@\"\n' '''\n"
		if err := os.WriteFile(zBin, []byte(zLauncher), 0o700); err != nil {
			t.Fatalf("write zBin: %v", err)
		}

		bins := map[string]string{
			MFluxFlux2CLI:       fluxBin,
			MFluxZImageTurboCLI: zBin,
		}
		adapter, err := NewMFluxAdapter(MFluxConfig{
			LookPath: func(file string) (string, error) {
				if p, ok := bins[file]; ok {
					return p, nil
				}
				return "", errors.New("not found")
			},
			Env:                          []string{"LINGER_TEST_OUT_PNG=" + pngSrc},
			ProbeTimeout:                 1500 * time.Millisecond,
			RequireVerifiedSecurityFloor: true,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		defer func() { _ = adapter.Close(context.Background()) }()

		// 1. Transient non-zero probe exit on fluxBin fails closed without
		//    poisoning adapter.probeCache for the immediate next request.
		_, transientErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "transient probe crash",
		})
		if !errors.Is(transientErr, ErrMFluxSecurityFloorBlocked) {
			t.Fatalf("transient probe exit err = %v, want ErrMFluxSecurityFloorBlocked", transientErr)
		}
		if err := os.Remove(failOnceFlag); err != nil {
			t.Fatalf("remove failOnceFlag: %v", err)
		}

		// 2. Now launch a real hanging Z-Image subprocess probe concurrently
		//    with a healthy Flux generation and verify complete isolation.
		var wg sync.WaitGroup
		var zErr error
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, zErr = adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:  PresetZImageTurboID,
				Prompt: "real hanging z-image probe",
			})
		}()

		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if _, statErr := os.Stat(zStartedMarker); statErr == nil {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if _, statErr := os.Stat(zStartedMarker); statErr != nil {
			t.Fatal("timed out waiting for real z-image subprocess probe to start")
		}

		fluxRes, fluxErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "healthy real subprocess flux",
		})
		wg.Wait()

		if !errors.Is(zErr, ErrMFluxSecurityFloorBlocked) {
			t.Fatalf("real z-image timeout err = %v, want ErrMFluxSecurityFloorBlocked", zErr)
		}
		if fluxErr != nil {
			t.Fatalf("real concurrent Flux Generate failed: %v", fluxErr)
		}
		if fluxRes.ContentType != "image/png" || fluxRes.SizeBytes != len(tinyPNG) {
			t.Fatalf("unexpected real Flux result: contentType=%q size=%d", fluxRes.ContentType, fluxRes.SizeBytes)
		}
	})
}
