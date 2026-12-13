package worldradio

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func TestAirGapControllerEnvRuntimeAndFile(t *testing.T) {
	envVars := []string{
		"LINGER_AIR_GAPPED",
		"TEAMHUB_ENTERPRISE_STRICT_AIRGAP",
		"TEAMHUB_COMPANION_AIR_GAPPED",
	}
	for _, key := range envVars {
		t.Run("env_"+key, func(t *testing.T) {
			ctrl := NewAirGapController(AirGapOptions{
				Getenv: func(k string) string {
					if k == key {
						return "true"
					}
					return ""
				},
			})
			if !ctrl.IsAirGapped() {
				t.Fatalf("expected IsAirGapped()=true when %s=true", key)
			}
		})
	}

	t.Run("runtime toggle invokes cutoff callback immediately", func(t *testing.T) {
		var cutCount atomic.Int32
		ctrl := NewAirGapController(AirGapOptions{
			Getenv: func(string) string { return "" },
		})
		ctrl.OnEnabled(func() { cutCount.Add(1) })
		if ctrl.IsAirGapped() {
			t.Fatal("expected initial air-gap false")
		}
		ctrl.SetAirGapped(true)
		if !ctrl.IsAirGapped() || cutCount.Load() != 1 {
			t.Fatalf("air_gapped=%v cutCount=%d, want true and 1", ctrl.IsAirGapped(), cutCount.Load())
		}
		ctrl.SetAirGapped(false)
		if ctrl.IsAirGapped() {
			t.Fatal("expected air-gap false after disabling")
		}
	})

	t.Run("state directory air-gap.json and symlink rejection", func(t *testing.T) {
		dir := t.TempDir()
		ctrl := NewAirGapController(AirGapOptions{
			StateDirectory: dir,
			Getenv:         func(string) string { return "" },
		})
		if ctrl.IsAirGapped() {
			t.Fatal("expected false without air-gap.json")
		}
		cfgPath := filepath.Join(dir, "air-gap.json")
		if err := os.WriteFile(cfgPath, []byte(`{"enabled": true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if !ctrl.IsAirGapped() {
			t.Fatal("expected true with air-gap.json enabled=true")
		}
		if err := os.Remove(cfgPath); err != nil {
			t.Fatal(err)
		}

		// Symlinked air-gap.json is ignored safely.
		realFile := filepath.Join(dir, "other.json")
		if err := os.WriteFile(realFile, []byte(`{"enabled": true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(realFile, cfgPath); err == nil {
			if ctrl.IsAirGapped() {
				t.Fatal("symlink air-gap.json must not be trusted")
			}
		}
	})
}
