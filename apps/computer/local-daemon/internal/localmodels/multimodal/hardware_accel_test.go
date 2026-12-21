package multimodal

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestHardwareAccelDefaultAndPersistenceRoundtrip(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	fixedNow := func() time.Time {
		return time.Date(2026, 12, 21, 9, 30, 0, 0, time.UTC)
	}

	initial := getHardwareAccelForHost(stateDir, "darwin", "arm64", func() bool { return false })
	if !initial.Enabled {
		t.Fatalf("expected hardware accel enabled by default, got %+v", initial)
	}
	if initial.DetectedBackend != "metal" || initial.EffectiveBackend != "metal" {
		t.Fatalf("unexpected macOS arm64 backend: %+v", initial)
	}
	if initial.DeviceLabel != "Apple Silicon · Metal / CoreML" {
		t.Fatalf("unexpected device label: %q", initial.DeviceLabel)
	}
	if len(initial.AppliesTo) == 0 || len(initial.ExcludedEngines) != 2 {
		t.Fatalf("expected explicit applies_to and apple silicon excluded_engines, got %+v", initial)
	}

	disabled, err := setHardwareAccelForHost(stateDir, false, 0, "darwin", "arm64", func() bool { return false }, fixedNow)
	if err != nil {
		t.Fatalf("setHardwareAccelForHost(false): %v", err)
	}
	if disabled.Enabled || disabled.EffectiveBackend != "cpu" || disabled.DetectedBackend != "metal" {
		t.Fatalf("expected CPU effective backend when disabled, got %+v", disabled)
	}
	if disabled.UpdatedAt != "2026-12-21T09:30:00Z" {
		t.Fatalf("unexpected updated_at: %q", disabled.UpdatedAt)
	}

	path := HardwareAccelFilePath(stateDir)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("expected persisted file at %s: %v", path, err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 file permissions, got %o", info.Mode().Perm())
	}

	reloaded := getHardwareAccelForHost(stateDir, "darwin", "arm64", func() bool { return false })
	if reloaded.Enabled || reloaded.EffectiveBackend != "cpu" || reloaded.UpdatedAt != "2026-12-21T09:30:00Z" {
		t.Fatalf("expected persisted disabled preference on reload, got %+v", reloaded)
	}

	reenabled, err := setHardwareAccelForHost(stateDir, true, 0, "darwin", "arm64", func() bool { return false }, fixedNow)
	if err != nil {
		t.Fatalf("setHardwareAccelForHost(true): %v", err)
	}
	if !reenabled.Enabled || reenabled.EffectiveBackend != "metal" {
		t.Fatalf("expected re-enabled metal backend, got %+v", reenabled)
	}
}

func TestHardwareAccelCrossPlatformDetection(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	cases := []struct {
		name        string
		goos        string
		goarch      string
		nvidia      bool
		wantBackend string
		wantLabel   string
	}{
		{
			name:        "apple silicon",
			goos:        "darwin",
			goarch:      "arm64",
			wantBackend: "metal",
			wantLabel:   "Apple Silicon · Metal / CoreML",
		},
		{
			name:        "intel mac",
			goos:        "darwin",
			goarch:      "amd64",
			wantBackend: "coreml",
			wantLabel:   "macOS Intel · CoreML",
		},
		{
			name:        "windows nvidia",
			goos:        "windows",
			goarch:      "amd64",
			nvidia:      true,
			wantBackend: "cuda",
			wantLabel:   "NVIDIA CUDA / DirectML",
		},
		{
			name:        "windows directml",
			goos:        "windows",
			goarch:      "amd64",
			nvidia:      false,
			wantBackend: "directml",
			wantLabel:   "Windows DirectML",
		},
		{
			name:        "linux nvidia",
			goos:        "linux",
			goarch:      "amd64",
			nvidia:      true,
			wantBackend: "cuda",
			wantLabel:   "NVIDIA CUDA",
		},
		{
			name:        "linux cpu",
			goos:        "linux",
			goarch:      "amd64",
			nvidia:      false,
			wantBackend: "cpu",
			wantLabel:   "CPU",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := getHardwareAccelForHost(stateDir, tc.goos, tc.goarch, func() bool { return tc.nvidia })
			if got.DetectedBackend != tc.wantBackend || got.EffectiveBackend != tc.wantBackend {
				t.Fatalf("backend=%q/%q want %q", got.DetectedBackend, got.EffectiveBackend, tc.wantBackend)
			}
			if got.DeviceLabel != tc.wantLabel {
				t.Fatalf("label=%q want %q", got.DeviceLabel, tc.wantLabel)
			}
		})
	}
}

func TestHardwareAccelRejectsSymlinkWrite(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	t.Parallel()

	stateDir := t.TempDir()
	path := HardwareAccelFilePath(stateDir)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	target := filepath.Join(t.TempDir(), "escape.json")
	if err := os.Symlink(target, path); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := SetHardwareAccel(stateDir, false); err == nil {
		t.Fatal("expected symlink write refusal")
	}
}

func TestHardwareAccelRejectsParentDirectorySymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privileges on Windows")
	}
	t.Parallel()

	stateDir := t.TempDir()
	outsideDir := t.TempDir()
	symlinkParent := filepath.Join(stateDir, hardwareAccelDirName)
	if err := os.Symlink(outsideDir, symlinkParent); err != nil {
		t.Fatalf("symlink parent: %v", err)
	}
	if _, err := SetHardwareAccel(stateDir, false); err == nil {
		t.Fatal("expected parent directory symlink write refusal")
	}
	if _, err := os.Stat(filepath.Join(outsideDir, hardwareAccelFileName)); !os.IsNotExist(err) {
		t.Fatalf("expected nothing written outside stateDir, stat err=%v", err)
	}

	// Pre-populated file behind a parent symlink must also be ignored on read.
	if err := os.WriteFile(filepath.Join(outsideDir, hardwareAccelFileName), []byte(`{"version":1,"enabled":false}`), 0o600); err != nil {
		t.Fatalf("seed outside file: %v", err)
	}
	got := GetHardwareAccel(stateDir)
	if !got.Enabled {
		t.Fatalf("expected symlinked parent file to be ignored (default enabled=true), got %+v", got)
	}
}

func TestHardwareAccelMonotonicSeqRejectsStaleOverwrite(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	newer, err := SetHardwareAccelWithSeq(stateDir, true, 200)
	if err != nil {
		t.Fatalf("SetHardwareAccelWithSeq(true, 200): %v", err)
	}
	if !newer.Enabled || newer.Seq != 200 {
		t.Fatalf("expected enabled=true seq=200, got %+v", newer)
	}

	// Out-of-order stale write with lower seq MUST NOT overwrite disk and must
	// return the newer persisted state.
	stale, err := SetHardwareAccelWithSeq(stateDir, false, 100)
	if err != nil {
		t.Fatalf("SetHardwareAccelWithSeq(false, 100): %v", err)
	}
	if !stale.Enabled || stale.Seq != 200 {
		t.Fatalf("stale lower seq must not overwrite newer state: got %+v", stale)
	}

	reloaded := GetHardwareAccel(stateDir)
	if !reloaded.Enabled || reloaded.Seq != 200 {
		t.Fatalf("disk state must remain enabled=true seq=200, got %+v", reloaded)
	}

	// Strictly higher seq updates state cleanly.
	next, err := SetHardwareAccelWithSeq(stateDir, false, 250)
	if err != nil {
		t.Fatalf("SetHardwareAccelWithSeq(false, 250): %v", err)
	}
	if next.Enabled || next.Seq != 250 {
		t.Fatalf("expected enabled=false seq=250, got %+v", next)
	}

	// Legacy seq=0 callers remain backward compatible without regressing seq.
	legacy, err := SetHardwareAccel(stateDir, true)
	if err != nil {
		t.Fatalf("legacy SetHardwareAccel(true): %v", err)
	}
	if !legacy.Enabled || legacy.Seq != 250 {
		t.Fatalf("legacy write should update enabled=true while preserving seq=250, got %+v", legacy)
	}
}
