//go:build windows

package herdrcore

import (
	"os/exec"
	"syscall"
	"testing"

	"golang.org/x/sys/windows"
)

func TestHideSubprocessWindow(t *testing.T) {
	hideSubprocessWindow(nil)

	cmd := exec.Command("hc.exe", "--version")
	hideSubprocessWindow(cmd)
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.HideWindow {
		t.Fatalf("expected HideWindow=true, got %+v", cmd.SysProcAttr)
	}
	if cmd.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW == 0 {
		t.Fatalf("expected CREATE_NO_WINDOW, got %#x", cmd.SysProcAttr.CreationFlags)
	}

	existing := exec.Command("hc.exe", "connect")
	existing.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_PROCESS_GROUP}
	hideSubprocessWindow(existing)
	if existing.SysProcAttr.CreationFlags&(windows.CREATE_NEW_PROCESS_GROUP|windows.CREATE_NO_WINDOW) != (windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_NO_WINDOW) {
		t.Fatalf("expected preserved flags plus CREATE_NO_WINDOW, got %#x", existing.SysProcAttr.CreationFlags)
	}
}
