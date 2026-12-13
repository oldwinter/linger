//go:build darwin

package ui

import (
	"fmt"
	"os/exec"
	"strings"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
)

func nativeDialogsSupported() bool {
	_, err := exec.LookPath("/usr/bin/osascript")
	return err == nil
}

func nativeSelectMode(current installProfile) (installProfile, error) {
	script := `button returned of (display dialog "Choose your LingerX installation profile.\n\nSimple Mode Core installs the minimal local-first workspace.\nExpert Mode adds optional extensions (Voice, Computer-Use) when offered by the release." with title "LingerX Installer" buttons {"Cancel", "Expert Mode", "Simple Mode Core"} default button "Simple Mode Core")`
	out, err := exec.Command("/usr/bin/osascript", "-e", script).Output()
	if err != nil {
		return current, fmt.Errorf("installation cancelled")
	}
	switch strings.TrimSpace(string(out)) {
	case "Expert Mode":
		return manifest.ModeExpert, nil
	case "Simple Mode Core":
		return manifest.ModeSimple, nil
	default:
		return current, fmt.Errorf("installation cancelled")
	}
}

func nativeConfirmPlan(plan audit.NetworkPlan) (bool, error) {
	summary := formatNativePlanSummary(plan, "Every file is verified by SHA-256 before installation.")
	msg := escapeAppleScript(summary)
	script := fmt.Sprintf(`button returned of (display dialog "%s" with title "LingerX Transparent Network Plan" buttons {"Cancel", "Install"} default button "Install")`, msg)
	out, err := exec.Command("/usr/bin/osascript", "-e", script).Output()
	if err != nil {
		return false, fmt.Errorf("confirmation dialog cancelled: %w", err)
	}
	return strings.TrimSpace(string(out)) == "Install", nil
}

func nativeNotifyComplete(version, installDir, auditFile string) {
	msg := escapeAppleScript(fmt.Sprintf("LingerX v%s has been verified and installed to:\n%s\n\nTransparent network audit saved to:\n%s", version, installDir, auditFile))
	script := fmt.Sprintf(`display dialog "%s" with title "LingerX Installed" buttons {"Done"} default button "Done"`, msg)
	_ = exec.Command("/usr/bin/osascript", "-e", script).Run()
}

func nativeNotifyError(err error) {
	msg := escapeAppleScript(fmt.Sprintf("LingerX installation did not complete:\n%v\n\nAny previous installation was preserved untouched.", err))
	script := fmt.Sprintf(`display dialog "%s" with title "LingerX Installer Error" buttons {"OK"} default button "OK" with icon stop`, msg)
	_ = exec.Command("/usr/bin/osascript", "-e", script).Run()
}

func escapeAppleScript(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	s = strings.ReplaceAll(s, "\n", `\n`)
	return s
}
