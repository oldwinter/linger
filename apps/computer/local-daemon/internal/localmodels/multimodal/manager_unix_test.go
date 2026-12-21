//go:build !windows

package multimodal

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestManagerMidFlightAirgapKillsGrandchildUvProcessTree(t *testing.T) {
	// Not parallel because airgap state is process-wide.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(false, "grandchild-init", false); err != nil {
		t.Fatalf("disable airgap: %v", err)
	}
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prevAirgap, "grandchild-restore", false)
	})

	homeDir := t.TempDir()
	fakeBinDir := filepath.Join(homeDir, ".local", "bin")
	if err := os.MkdirAll(fakeBinDir, 0o700); err != nil {
		t.Fatalf("mkdir fakeBinDir: %v", err)
	}
	grandchildPIDFile := filepath.Join(homeDir, "grandchild.pid")
	fakeUV := filepath.Join(fakeBinDir, "uv")
	script := "#!/bin/sh\n" +
		"if [ \"$1\" = \"venv\" ]; then\n" +
		"  shift\n" +
		"  while [ \"$#\" -gt 1 ]; do shift; done\n" +
		"  mkdir -p \"$1/bin\"\n" +
		"  printf '#!/bin/sh\\necho 0.24.0\\n' > \"$1/bin/python\"\n" +
		"  chmod +x \"$1/bin/python\"\n" +
		"  exit 0\n" +
		"fi\n" +
		"sleep 60 &\n" +
		"echo $! > \"" + grandchildPIDFile + "\"\n" +
		"wait\n"
	if err := os.WriteFile(fakeUV, []byte(script), 0o700); err != nil {
		t.Fatalf("write fake uv: %v", err)
	}
	t.Setenv("PATH", fakeBinDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	ledger := &networkactivity.Ledger{}
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		HomeDirectory:            homeDir,
		ExtraPathDirs:            []string{fakeBinDir},
		AllowUnsupportedPlatform: true,
		ActivityLedger:           ledger,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	if _, err := mgr.Act(context.Background(), ManagerActionRequest{
		TargetType: "engine",
		TargetID:   "mflux",
		Action:     "install",
	}); err != nil {
		t.Fatalf("start engine install: %v", err)
	}

	// Wait for grandchild PID file to appear.
	var grandchildPID int
	pidDeadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(pidDeadline) {
		raw, readErr := os.ReadFile(grandchildPIDFile)
		if readErr == nil {
			if parsed, convErr := strconv.Atoi(strings.TrimSpace(string(raw))); convErr == nil && parsed > 1 {
				grandchildPID = parsed
				break
			}
		}
		time.Sleep(30 * time.Millisecond)
	}
	if grandchildPID <= 1 {
		t.Fatal("timed out waiting for fake uv grandchild PID")
	}
	t.Cleanup(func() {
		if grandchildPID > 1 {
			_ = syscall.Kill(grandchildPID, syscall.SIGKILL)
		}
	})

	// Flip Air-Gapped Mode ON mid-install and verify entire process tree (including grandchild) exits.
	if _, err := airgap.SetEnabled(true, "grandchild-kill", false); err != nil {
		t.Fatalf("enable airgap: %v", err)
	}

	drainDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(drainDeadline) {
		mgr.mu.Lock()
		active := len(mgr.activeJobs)
		mgr.mu.Unlock()
		if active == 0 {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	mgr.mu.Lock()
	remaining := len(mgr.activeJobs)
	mgr.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected activeJobs to drain after airgap enable, remaining=%d", remaining)
	}

	// Confirm grandchild process is completely gone.
	goneDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(goneDeadline) {
		err := syscall.Kill(grandchildPID, 0)
		if errors.Is(err, syscall.ESRCH) {
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("grandchild PID %d survived airgap process-group termination", grandchildPID)
}
