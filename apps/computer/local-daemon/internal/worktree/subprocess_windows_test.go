//go:build windows

package worktree

import (
	"os/exec"
	"testing"

	"golang.org/x/sys/windows"
)

func TestHideSubprocessWindow(t *testing.T) {
	hideSubprocessWindow(nil)

	cmd := exec.Command("git", "status")
	hideSubprocessWindow(cmd)
	if cmd.SysProcAttr == nil || !cmd.SysProcAttr.HideWindow {
		t.Fatalf("expected HideWindow=true, got %+v", cmd.SysProcAttr)
	}
	if cmd.SysProcAttr.CreationFlags&windows.CREATE_NO_WINDOW == 0 {
		t.Fatalf("expected CREATE_NO_WINDOW, got %#x", cmd.SysProcAttr.CreationFlags)
	}
}
