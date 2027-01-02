//go:build !windows

package mobilegateway

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestRelayChainConfigPOSIXConfinementRejectsFIFOSymlinkHardlinkAndSymlinkParent(t *testing.T) {
	t.Parallel()
	sampleCfg := RelayChainConfig{
		Version:             relayChainConfigVersion,
		SelectionPolicy:     RelaySelectionPriority,
		FailbackCooldownSec: defaultFailbackCooldownS,
		PerHostTimeoutSec:   defaultPerHostTimeoutSec,
		Relays: []RelayChainEntry{
			{
				ID:      "r_posix",
				Label:   "POSIX Relay",
				URL:     "wss://posix.example.com",
				Enabled: true,
			},
		},
	}

	// 1. Real POSIX FIFO (mkfifo): read and save MUST fail fast without hanging.
	t.Run("fifo_fast_fail", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		fifoPath := filepath.Join(dir, "mobile-relay-chain.json")
		if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
			t.Fatalf("mkfifo: %v", err)
		}

		readDone := make(chan RelayChainConfig, 1)
		go func() {
			readDone <- readRelayChainConfigFile(fifoPath, false)
		}()
		timer := time.NewTimer(200 * time.Millisecond)
		defer timer.Stop()
		select {
		case cfg := <-readDone:
			if len(cfg.Relays) != 0 {
				t.Fatalf("expected default empty config for FIFO, got %+v", cfg)
			}
		case <-timer.C:
			t.Fatal("readRelayChainConfigFile hung on POSIX FIFO")
		}

		saveDone := make(chan error, 1)
		go func() {
			saveDone <- saveRelayChainConfigFile(fifoPath, sampleCfg)
		}()
		saveTimer := time.NewTimer(200 * time.Millisecond)
		defer saveTimer.Stop()
		select {
		case err := <-saveDone:
			if err == nil {
				t.Fatal("saveRelayChainConfigFile unexpectedly succeeded on POSIX FIFO")
			}
		case <-saveTimer.C:
			t.Fatal("saveRelayChainConfigFile hung on POSIX FIFO")
		}
	})

	// 2. Real symlink file: neither read nor save may follow it outside.
	t.Run("symlink_file_rejected", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		outsideDir := t.TempDir()
		outsideFile := filepath.Join(outsideDir, "outside.json")
		if err := os.WriteFile(outsideFile, []byte(`{"version":1,"selection_policy":"priority","failback_cooldown_sec":30,"per_host_timeout_sec":15,"relays":[{"id":"r_ext","label":"Ext","url":"wss://ext.example.com","enabled":true,"priority":0,"has_auth_token":false}]}`), 0o600); err != nil {
			t.Fatalf("write outside file: %v", err)
		}
		symPath := filepath.Join(dir, "mobile-relay-chain.json")
		if err := os.Symlink(outsideFile, symPath); err != nil {
			t.Fatalf("symlink: %v", err)
		}

		if cfg := readRelayChainConfigFile(symPath, false); len(cfg.Relays) != 0 {
			t.Fatalf("readRelayChainConfigFile followed symlink: %+v", cfg)
		}
		if err := saveRelayChainConfigFile(symPath, sampleCfg); err == nil {
			t.Fatal("saveRelayChainConfigFile unexpectedly overwrote symlink")
		}
		raw, err := os.ReadFile(outsideFile)
		if err != nil {
			t.Fatalf("read outside file: %v", err)
		}
		if string(raw) == "" || len(raw) < 20 {
			t.Fatalf("outside file was modified unexpectedly")
		}
	})

	// 3. Real hardlink (nlink=2): read and save MUST reject multi-link targets.
	t.Run("hardlink_rejected", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		original := filepath.Join(dir, "other.json")
		if err := saveRelayChainConfigFile(original, sampleCfg); err != nil {
			t.Fatalf("seed original: %v", err)
		}
		linkedPath := filepath.Join(dir, "mobile-relay-chain.json")
		if err := os.Link(original, linkedPath); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		if cfg := readRelayChainConfigFile(linkedPath, false); len(cfg.Relays) != 0 {
			t.Fatalf("readRelayChainConfigFile accepted nlink=2 hard link: %+v", cfg)
		}
		if err := saveRelayChainConfigFile(linkedPath, sampleCfg); err == nil {
			t.Fatal("saveRelayChainConfigFile unexpectedly accepted nlink=2 hard link")
		}
	})

	// 4. Real symlink parent directory: 0 writes may escape into outside directory.
	t.Run("symlink_parent_dir_rejected", func(t *testing.T) {
		t.Parallel()
		baseDir := t.TempDir()
		outsideDir := t.TempDir()
		symParent := filepath.Join(baseDir, "sym-parent")
		if err := os.Symlink(outsideDir, symParent); err != nil {
			t.Fatalf("symlink parent: %v", err)
		}
		targetPath := filepath.Join(symParent, "mobile-relay-chain.json")

		if err := saveRelayChainConfigFile(targetPath, sampleCfg); err == nil {
			t.Fatal("saveRelayChainConfigFile wrote through symlink parent dir")
		}
		entries, err := os.ReadDir(outsideDir)
		if err != nil {
			t.Fatalf("readdir outsideDir: %v", err)
		}
		if len(entries) != 0 {
			t.Fatalf("symlink parent write leaked files into outsideDir: %+v", entries)
		}
		if cfg := readRelayChainConfigFile(targetPath, false); len(cfg.Relays) != 0 {
			t.Fatalf("readRelayChainConfigFile read through symlink parent dir: %+v", cfg)
		}
	})
}
