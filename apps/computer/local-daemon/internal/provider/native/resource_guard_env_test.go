package native

import (
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestChildResourceGuardLimitsForRAMTiers(t *testing.T) {
	t.Parallel()
	const gib int64 = 1 << 30
	cases := []struct {
		name     string
		ram      int64
		mode     string
		want     ChildResourceGuardLimits
		wantOpen bool
	}{
		{
			name:     "16GB balanced",
			ram:      16 * gib,
			mode:     ChildResourceGuardBalanced,
			want:     ChildResourceGuardLimits{NodeMaxOldSpaceMB: 2048, GoMemLimitMiB: 1536, GoMaxProcs: 3},
			wantOpen: true,
		},
		{
			name:     "24GB balanced",
			ram:      24 * gib,
			mode:     ChildResourceGuardBalanced,
			want:     ChildResourceGuardLimits{NodeMaxOldSpaceMB: 3072, GoMemLimitMiB: 2560, GoMaxProcs: 4},
			wantOpen: true,
		},
		{
			name:     "32GB balanced",
			ram:      32 * gib,
			mode:     ChildResourceGuardBalanced,
			want:     ChildResourceGuardLimits{NodeMaxOldSpaceMB: 4096, GoMemLimitMiB: 4096, GoMaxProcs: 6},
			wantOpen: true,
		},
		{
			name:     "64GB balanced",
			ram:      64 * gib,
			mode:     ChildResourceGuardBalanced,
			want:     ChildResourceGuardLimits{NodeMaxOldSpaceMB: 6144, GoMemLimitMiB: 6144, GoMaxProcs: 8},
			wantOpen: true,
		},
		{
			name:     "24GB conservative",
			ram:      24 * gib,
			mode:     ChildResourceGuardConservative,
			want:     ChildResourceGuardLimits{NodeMaxOldSpaceMB: 2048, GoMemLimitMiB: 1536, GoMaxProcs: 3},
			wantOpen: true,
		},
		{
			name:     "off disables limits",
			ram:      24 * gib,
			mode:     ChildResourceGuardOff,
			wantOpen: false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := ChildResourceGuardLimitsForRAM(tc.ram, tc.mode)
			if ok != tc.wantOpen {
				t.Fatalf("enabled = %v, want %v", ok, tc.wantOpen)
			}
			if got != tc.want {
				t.Fatalf("limits = %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestApplyChildResourceGuardEnvIdempotentAndRespectsExisting(t *testing.T) {
	t.Setenv(EnvChildResourceGuard, "")
	const gib int64 = 1 << 30

	t.Run("injects defaults for managed operation env", func(t *testing.T) {
		env := map[string]string{
			"PATH":             "/usr/bin",
			process.EnvManaged: "1",
		}
		applyChildResourceGuardEnvWithRAM(env, 24*gib)
		if env["NODE_OPTIONS"] != "--max-old-space-size=3072" {
			t.Fatalf("NODE_OPTIONS = %q", env["NODE_OPTIONS"])
		}
		if env["GOMEMLIMIT"] != "2560MiB" {
			t.Fatalf("GOMEMLIMIT = %q", env["GOMEMLIMIT"])
		}
		if env["GOMAXPROCS"] != "4" {
			t.Fatalf("GOMAXPROCS = %q", env["GOMAXPROCS"])
		}
		// Idempotent on second call.
		applyChildResourceGuardEnvWithRAM(env, 24*gib)
		if env["NODE_OPTIONS"] != "--max-old-space-size=3072" {
			t.Fatalf("second apply mutated NODE_OPTIONS to %q", env["NODE_OPTIONS"])
		}
	})

	t.Run("appends to existing NODE_OPTIONS without overwriting other flags", func(t *testing.T) {
		env := map[string]string{
			process.EnvManaged: "1",
			"NODE_OPTIONS":     "--enable-source-maps --dns-result-order=ipv4first",
		}
		applyChildResourceGuardEnvWithRAM(env, 24*gib)
		want := "--enable-source-maps --dns-result-order=ipv4first --max-old-space-size=3072"
		if env["NODE_OPTIONS"] != want {
			t.Fatalf("NODE_OPTIONS = %q, want %q", env["NODE_OPTIONS"], want)
		}
	})

	t.Run("preserves explicit user limits", func(t *testing.T) {
		env := map[string]string{
			process.EnvManaged: "1",
			"NODE_OPTIONS":     "--max-old-space-size=8192 --trace-warnings",
			"GOMEMLIMIT":       "6GiB",
			"GOMAXPROCS":       "12",
		}
		applyChildResourceGuardEnvWithRAM(env, 24*gib)
		if env["NODE_OPTIONS"] != "--max-old-space-size=8192 --trace-warnings" {
			t.Fatalf("NODE_OPTIONS overwritten: %q", env["NODE_OPTIONS"])
		}
		if env["GOMEMLIMIT"] != "6GiB" {
			t.Fatalf("GOMEMLIMIT overwritten: %q", env["GOMEMLIMIT"])
		}
		if env["GOMAXPROCS"] != "12" {
			t.Fatalf("GOMAXPROCS overwritten: %q", env["GOMAXPROCS"])
		}
	})

	t.Run("off mode skips injection", func(t *testing.T) {
		env := map[string]string{
			process.EnvManaged:    "1",
			EnvChildResourceGuard: "off",
		}
		applyChildResourceGuardEnvWithRAM(env, 24*gib)
		if env["NODE_OPTIONS"] != "" || env["GOMEMLIMIT"] != "" || env["GOMAXPROCS"] != "" {
			t.Fatalf("expected no limits in off mode, got %+v", env)
		}
	})

	t.Run("skips non-operation processes without LINGERX_MANAGED=1", func(t *testing.T) {
		env := map[string]string{"PATH": "/usr/bin"}
		applyChildResourceGuardEnvWithRAM(env, 24*gib)
		if env["NODE_OPTIONS"] != "" || env["GOMEMLIMIT"] != "" || env["GOMAXPROCS"] != "" {
			t.Fatalf("expected non-operation env untouched, got %+v", env)
		}
	})
}

func TestDetectV8HeapOOMAndHint(t *testing.T) {
	t.Parallel()
	if !DetectV8HeapOOM("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory") {
		t.Fatal("expected V8 heap OOM detection")
	}
	if DetectV8HeapOOM("context deadline exceeded") {
		t.Fatal("unexpected V8 heap OOM match")
	}
	hint := V8HeapOOMHint(map[string]string{EnvChildResourceGuard: "balanced"})
	if !strings.Contains(hint, EnvChildResourceGuard) {
		t.Fatalf("expected hint to reference %s, got %q", EnvChildResourceGuard, hint)
	}
	if offHint := V8HeapOOMHint(map[string]string{EnvChildResourceGuard: "off"}); offHint != "" {
		t.Fatalf("expected empty hint when off, got %q", offHint)
	}
}
