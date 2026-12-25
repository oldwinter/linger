//go:build darwin

package mobilegateway

import (
	"context"
	"errors"
	"os/exec"
	"testing"
	"time"
)

func TestDarwinReadBoundedCommandOutputSubprocessCapAndReap(t *testing.T) {
	t.Parallel()

	t.Run("within_cap", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/bin/sh", "-c", `printf 'HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\n'`)
		out, err := readBoundedCommandOutput(cmd, maxSystemProxyOutputBytes)
		if err != nil {
			t.Fatalf("readBoundedCommandOutput within cap: %v", err)
		}
		cfg := parseDarwinScutilProxy(string(out))
		if cfg.proxyURL == nil || cfg.proxyURL.String() != "http://127.0.0.1:7890" {
			t.Fatalf("parsed proxyURL = %v, want http://127.0.0.1:7890", cfg.proxyURL)
		}
		if cmd.ProcessState == nil {
			t.Fatal("expected subprocess ProcessState to be populated after reaping")
		}
	})

	t.Run("exceeds_cap_kills_and_reaps", func(t *testing.T) {
		t.Parallel()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/bin/sh", "-c", `dd if=/dev/zero bs=1024 count=128 2>/dev/null | tr '\0' 'a'`)
		out, err := readBoundedCommandOutput(cmd, maxSystemProxyOutputBytes)
		if !errors.Is(err, errSystemProxyOutputTooLarge) {
			t.Fatalf("oversized subprocess err = %v (len=%d), want errSystemProxyOutputTooLarge", err, len(out))
		}
		if cmd.ProcessState == nil {
			t.Fatal("expected oversized subprocess to be reaped (ProcessState == nil)")
		}
	})
}
