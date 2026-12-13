package ui

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/downloader"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
)

// UIMode selects CLI or lightweight native OS dialogs.
type UIMode string

const (
	// UIModeAuto selects native dialogs when launched without a terminal on macOS/Windows, else CLI.
	UIModeAuto UIMode = "auto"
	// UIModeCLI forces terminal/CLI interaction.
	UIModeCLI UIMode = "cli"
	// UIModeNative forces lightweight OS dialogs where supported.
	UIModeNative UIMode = "native"
)

// ParseUIMode validates a --ui flag value.
func ParseUIMode(raw string) (UIMode, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", string(UIModeAuto):
		return UIModeAuto, nil
	case string(UIModeCLI):
		return UIModeCLI, nil
	case string(UIModeNative):
		return UIModeNative, nil
	default:
		return "", fmt.Errorf("invalid ui mode %q: expected auto, cli, or native", raw)
	}
}

// Presenter renders transparent installation progress and handles prompts.
type Presenter struct {
	In       io.Reader
	Out      io.Writer
	Err      io.Writer
	Mode     UIMode
	JSONOnly bool
	TTY      bool
}

// NewPresenter creates a Presenter bound to stdio.
func NewPresenter(mode UIMode, jsonOnly bool) *Presenter {
	return &Presenter{
		In:       os.Stdin,
		Out:      os.Stdout,
		Err:      os.Stderr,
		Mode:     mode,
		JSONOnly: jsonOnly,
		TTY:      isTerminalFile(os.Stdin) && isTerminalFile(os.Stdout),
	}
}

func isTerminalFile(f *os.File) bool {
	if f == nil {
		return false
	}
	info, err := f.Stat()
	if err != nil {
		return false
	}
	return (info.Mode() & os.ModeCharDevice) != 0
}

// UseNative reports whether native OS dialogs should be used for this run.
func (p *Presenter) UseNative() bool {
	if p.JSONOnly {
		return false
	}
	if p.Mode == UIModeNative {
		return nativeDialogsSupported()
	}
	if p.Mode == UIModeAuto && !p.TTY {
		return nativeDialogsSupported()
	}
	return false
}

type installProfile = manifest.InstallMode

func formatNativePlanSummary(plan audit.NetworkPlan, closingNote string) string {
	lines := []string{
		fmt.Sprintf("LingerX v%s (Ed25519 signature verified)", plan.ReleaseVersion),
		fmt.Sprintf("Profile: %s mode | Total: %s", plan.InstallMode, audit.FormatBytes(plan.TotalBytes)),
		fmt.Sprintf("Install directory: %s", plan.InstallDir),
		"",
		"Declared download sources:",
	}
	for _, c := range plan.Components {
		lines = append(lines, fmt.Sprintf("- %s (%s) from %s", c.Label, audit.FormatBytes(c.SizeBytes), c.Domain))
	}
	lines = append(lines, "", closingNote)
	return strings.Join(lines, "\n")
}

// PrintBanner prints the installer header in human CLI mode.
func (p *Presenter) PrintBanner(installerVersion, keyFingerprint string) {
	if p.JSONOnly {
		return
	}
	_, _ = fmt.Fprintf(p.Out, "LingerX Web Installer (%s)\n", installerVersion)
	_, _ = fmt.Fprintf(p.Out, "Trust root: Ed25519 key %s | Local-first & network-transparent\n\n", audit.ShortDigest(keyFingerprint))
}

// PrintStatus prints a live lifecycle message.
func (p *Presenter) PrintStatus(msg string) {
	if p.JSONOnly {
		return
	}
	_, _ = fmt.Fprintln(p.Out, msg)
}

// PrintPlan renders the complete pre-download transparent network manifest.
func (p *Presenter) PrintPlan(plan audit.NetworkPlan) {
	if p.JSONOnly {
		return
	}
	_, _ = fmt.Fprintln(p.Out, audit.FormatPlan(plan))
}

// PromptMode optionally lets an interactive user choose Simple vs Expert mode
// when neither --mode nor --yes was explicitly specified.
func (p *Presenter) PromptMode(current manifest.InstallMode) (manifest.InstallMode, error) {
	if p.JSONOnly {
		return current, nil
	}
	if p.UseNative() {
		return nativeSelectMode(current)
	}
	if !p.TTY {
		return current, nil
	}
	_, _ = fmt.Fprintln(p.Out, "Choose installation profile:")
	_, _ = fmt.Fprintln(p.Out, "  [1] Simple Mode Core (Default, minimal download)")
	_, _ = fmt.Fprintln(p.Out, "  [2] Expert Mode (Core + optional Voice / Computer-Use / Shell extensions)")
	_, _ = fmt.Fprint(p.Out, "Select [1/2] (default 1): ")
	reader := bufio.NewReader(p.In)
	line, err := reader.ReadString('\n')
	if err != nil && len(line) == 0 {
		return current, nil
	}
	switch strings.TrimSpace(line) {
	case "2", "expert", "Expert":
		return manifest.ModeExpert, nil
	default:
		return manifest.ModeSimple, nil
	}
}

// ConfirmPlan asks the user to approve the transparent download plan.
func (p *Presenter) ConfirmPlan(plan audit.NetworkPlan) (bool, error) {
	if p.JSONOnly {
		return true, nil
	}
	if p.UseNative() {
		return nativeConfirmPlan(plan)
	}
	_, _ = fmt.Fprintf(p.Out, "Proceed with downloading %d verified item(s) (%s total) into %s? [Y/n]: ",
		len(plan.Components), audit.FormatBytes(plan.TotalBytes), plan.InstallDir)
	reader := bufio.NewReader(p.In)
	line, err := reader.ReadString('\n')
	if err != nil && len(line) == 0 {
		return false, err
	}
	answer := strings.ToLower(strings.TrimSpace(line))
	return answer == "" || answer == "y" || answer == "yes", nil
}

// PrintProgress renders download transfer progress.
func (p *Presenter) PrintProgress(progress downloader.Progress) {
	if p.JSONOnly {
		return
	}
	pct := 0.0
	if progress.BytesTotal > 0 {
		pct = float64(progress.BytesDownloaded) * 100.0 / float64(progress.BytesTotal)
	}
	resumeTag := ""
	if progress.ResumedFrom > 0 {
		resumeTag = fmt.Sprintf(" (resumed from %s)", audit.FormatBytes(progress.ResumedFrom))
	}
	speedTag := ""
	if progress.BytesPerSecond > 0 {
		speedTag = fmt.Sprintf(" @ %s/s", audit.FormatBytes(int64(progress.BytesPerSecond)))
	}
	if p.TTY {
		_, _ = fmt.Fprintf(p.Out, "\r  -> %s [%5.1f%%] %s / %s from %s%s%s   ",
			progress.ComponentID, pct, audit.FormatBytes(progress.BytesDownloaded),
			audit.FormatBytes(progress.BytesTotal), progress.Domain, speedTag, resumeTag)
		if progress.BytesDownloaded >= progress.BytesTotal {
			_, _ = fmt.Fprintln(p.Out)
		}
		return
	}
	if progress.BytesDownloaded >= progress.BytesTotal {
		_, _ = fmt.Fprintf(p.Out, "  -> %s [100.0%%] %s from %s%s\n",
			progress.ComponentID, audit.FormatBytes(progress.BytesTotal), progress.Domain, resumeTag)
	}
}

// PrintFailover logs mirror failover transparently.
func (p *Presenter) PrintFailover(ev downloader.FailoverEvent) {
	if p.JSONOnly {
		return
	}
	_, _ = fmt.Fprintf(p.Out, "\n  ! Mirror failover for %s: %s -> %s (%s, saved %s)\n",
		ev.ComponentID, audit.HostOf(ev.FromURL), audit.HostOf(ev.ToURL), ev.Reason, audit.FormatBytes(ev.SavedBytes))
}

// PrintVerified prints per-component cryptographic verification confirmation.
func (p *Presenter) PrintVerified(comp audit.ComponentAudit) {
	if p.JSONOnly {
		return
	}
	_, _ = fmt.Fprintf(p.Out, "  [OK] %s: Ed25519 OK | SHA-256 OK (%s) | %s verified from %s\n",
		comp.ID, audit.ShortDigest(comp.ActualSHA256), audit.FormatBytes(comp.SizeBytes), comp.Domain)
}

// NotifyComplete presents completion details (native dialog when in native UI mode).
func (p *Presenter) NotifyComplete(version, installDir, auditFile string, notes []string) {
	if p.JSONOnly {
		return
	}
	_, _ = fmt.Fprintf(p.Out, "\nLingerX v%s installed successfully to %s\n", version, installDir)
	for _, note := range notes {
		_, _ = fmt.Fprintf(p.Out, "  - %s\n", note)
	}
	if auditFile != "" {
		_, _ = fmt.Fprintf(p.Out, "  - Network audit log written to %s\n", auditFile)
	}
	if p.UseNative() {
		nativeNotifyComplete(version, installDir, auditFile)
	}
}

// NotifyError presents failure details (native dialog when in native UI mode).
func (p *Presenter) NotifyError(err error) {
	if p.JSONOnly {
		return
	}
	_, _ = fmt.Fprintf(p.Err, "Error: %v\n", err)
	if p.UseNative() {
		nativeNotifyError(err)
	}
}
