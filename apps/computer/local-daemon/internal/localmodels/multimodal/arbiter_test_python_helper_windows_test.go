//go:build windows

package multimodal

import (
	"os/exec"
	"testing"

	"golang.org/x/sys/windows"
)

func probePIDAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	handle, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	waitRes, err := windows.WaitForSingleObject(handle, 0)
	return err == nil && waitRes == uint32(windows.WAIT_TIMEOUT)
}

func TestArbiterPythonProbePIDAliveSignaledHandleControl(t *testing.T) {
	t.Parallel()
	pyBin := resolveArbiterTestPython3(t)
	cmd := exec.Command(pyBin, "-c", "pass")
	if err := cmd.Start(); err != nil {
		t.Fatalf("start control process: %v", err)
	}
	pid := cmd.Process.Pid
	// Hold an extra kernel handle to the process object across exit so the
	// exited process remains a signaled kernel object (where OpenProcess still
	// succeeds) and verify probePIDAlive still reports false.
	held, err := windows.OpenProcess(windows.SYNCHRONIZE|windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		_ = cmd.Wait()
		t.Fatalf("OpenProcess(%d): %v", pid, err)
	}
	defer func() { _ = windows.CloseHandle(held) }()
	if err := cmd.Wait(); err != nil {
		t.Fatalf("wait control process: %v", err)
	}
	if probePIDAlive(pid) {
		t.Fatalf("probePIDAlive(%d) = true while process already exited with signaled handle held", pid)
	}
}
