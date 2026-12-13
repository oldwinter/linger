//go:build windows

package ui

import (
	"fmt"
	"syscall"
	"unsafe"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
)

const (
	mbOK              = 0x00000000
	mbYesNo           = 0x00000004
	mbYesNoCancel     = 0x00000003
	mbIconError       = 0x00000010
	mbIconQuestion    = 0x00000020
	mbIconInformation = 0x00000040
	idYes             = 6
	idNo              = 7
)

var (
	user32          = syscall.NewLazyDLL("user32.dll")
	procMessageBoxW = user32.NewProc("MessageBoxW")
)

func nativeDialogsSupported() bool {
	return true
}

func winMessageBox(title, body string, flags uintptr) int {
	titlePtr, err := syscall.UTF16PtrFromString(title)
	if err != nil {
		return 0
	}
	bodyPtr, err := syscall.UTF16PtrFromString(body)
	if err != nil {
		return 0
	}
	ret, _, _ := procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(bodyPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		flags,
	)
	return int(ret)
}

func nativeSelectMode(current installProfile) (installProfile, error) {
	body := "Choose LingerX installation profile:\n\n" +
		"Click YES for Simple Mode Core (recommended, minimal download).\n" +
		"Click NO for Expert Mode (Core + optional extensions).\n" +
		"Click CANCEL to exit."
	switch winMessageBox("LingerX Installer", body, mbYesNoCancel|mbIconQuestion) {
	case idYes:
		return manifest.ModeSimple, nil
	case idNo:
		return manifest.ModeExpert, nil
	default:
		return current, fmt.Errorf("installation cancelled")
	}
}

func nativeConfirmPlan(plan audit.NetworkPlan) (bool, error) {
	summary := formatNativePlanSummary(
		plan,
		"No undeclared network requests will be made. Proceed with verified download?",
	)
	ret := winMessageBox("LingerX Transparent Network Plan", summary, mbYesNo|mbIconInformation)
	return ret == idYes, nil
}

func nativeNotifyComplete(version, installDir, auditFile string) {
	body := fmt.Sprintf("LingerX v%s installed successfully to:\n%s\n\nTransparent network audit log:\n%s", version, installDir, auditFile)
	winMessageBox("LingerX Installed", body, mbOK|mbIconInformation)
}

func nativeNotifyError(err error) {
	body := fmt.Sprintf("LingerX installation failed:\n%v\n\nAny existing installation was preserved.", err)
	winMessageBox("LingerX Installer Error", body, mbOK|mbIconError)
}
