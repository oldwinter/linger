//go:build linux

package multimodal

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// TestLinuxLiveWaitidPGIDAndDetachedSetsidEnvStrippedFastExitReap verifies on
// Linux that a fast-exiting parent (<15ms) spawning BOTH an env-stripped
// same-PGID grandchild AND an env-stripped setsid() grandchild whose stdout and
// stderr are redirected to /dev/null (retaining only the inherited ExtraFiles
// sentinel pipe) has every descendant reaped before reapManagedCommandTree returns.
func TestLinuxLiveWaitidPGIDAndDetachedSetsidEnvStrippedFastExitReap(t *testing.T) {
	t.Parallel()
	shBin, err := exec.LookPath("sh")
	if err != nil {
		t.Fatalf("sh not found: %v", err)
	}
	sleepBin, err := exec.LookPath("sleep")
	if err != nil {
		t.Fatalf("sleep not found: %v", err)
	}
	setsidBin, setsidErr := exec.LookPath("setsid")

	dir := t.TempDir()
	samePGIDFile := filepath.Join(dir, "same_pgid.pid")
	setsidPIDFile := filepath.Join(dir, "setsid_devnull.pid")

	var script strings.Builder
	script.WriteString("set -e\n")
	script.WriteString("env -i " + strconv.Quote(sleepBin) + " 30 >/dev/null 2>&1 &\n")
	script.WriteString("echo $! > " + strconv.Quote(samePGIDFile) + "\n")
	if setsidErr == nil && setsidBin != "" {
		script.WriteString("env -i " + strconv.Quote(setsidBin) + " " + strconv.Quote(sleepBin) + " 30 >/dev/null 2>&1 &\n")
		script.WriteString("echo $! > " + strconv.Quote(setsidPIDFile) + "\n")
	}
	script.WriteString("exit 0\n")

	outputBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)
	cmd := exec.Command(shBin, "-c", script.String())
	cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), nil, shBin, nil)
	cmd.WaitDelay = defaultMultimodalPipeWaitDelay
	cmd.Stdout = outputBuf
	cmd.Stderr = outputBuf
	process.Prepare(cmd)

	tracker := prepareManagedCommandTracker(cmd)
	startErr := process.Start(cmd)
	afterStartManagedCommandTracker(cmd, tracker, outputBuf, startErr)
	if startErr != nil {
		t.Fatalf("process.Start: %v", startErr)
	}

	waitErr := waitManagedCommand(cmd)
	reapManagedCommandTree(cmd)
	if waitErr != nil {
		t.Fatalf("waitManagedCommand: %v (output=%s)", waitErr, outputBuf.String())
	}

	samePID := waitForHardeningPIDFile(t, samePGIDFile, time.Second)
	if err := syscall.Kill(samePID, 0); !errors.Is(err, syscall.ESRCH) {
		_ = syscall.Kill(samePID, syscall.SIGKILL)
		t.Fatalf("same-PGID env-stripped grandchild %d survived reap (err=%v)", samePID, err)
	}
	if setsidErr == nil && setsidBin != "" {
		detachedPID := waitForHardeningPIDFile(t, setsidPIDFile, time.Second)
		if err := syscall.Kill(detachedPID, 0); !errors.Is(err, syscall.ESRCH) {
			_ = syscall.Kill(detachedPID, syscall.SIGKILL)
			t.Fatalf("setsid /dev/null env-stripped grandchild %d survived reap (err=%v)", detachedPID, err)
		}
	}
}
