package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/installer"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/mirror"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/ui"
)

// Version is overridden at build time via -ldflags "-X main.Version=...".
var Version = "0.1.0-dev"

type cliConfig struct {
	mode              string
	modeExplicit      bool
	components        string
	mirrorMode        string
	mirrorURL         string
	manifestURL       string
	signatureURL      string
	feedURL           string
	channel           string
	installDir        string
	lingerHome        string
	auditFile         string
	publicKeyFile     string
	target            string
	uiMode            string
	dryRun            bool
	yes               bool
	jsonOutput        bool
	launch            bool
	noShortcuts       bool
	allowLoopbackHTTP bool
	disableProbe      bool
	uninstall         bool
	showVersion       bool
}

func main() {
	os.Exit(runMain(os.Args[1:]))
}

func runMain(args []string) int {
	ctx, cancelSignal := signal.NotifyContext(
		context.Background(),
		os.Interrupt,
		syscall.SIGTERM,
	)
	defer cancelSignal()
	return runCLI(ctx, args, os.Stdin, os.Stdout, os.Stderr)
}

func parseFlags(args []string, stderr io.Writer) (*cliConfig, error) {
	cfg := &cliConfig{}
	fs := flag.NewFlagSet("lingerx-installer", flag.ContinueOnError)
	fs.SetOutput(stderr)

	fs.StringVar(&cfg.mode, "mode", string(manifest.ModeSimple), "Installation profile: simple or expert")
	fs.StringVar(&cfg.components, "components", "", "Comma-separated optional component IDs to install (required core components are always included)")
	fs.StringVar(&cfg.mirrorMode, "mirror", string(mirror.ModeAuto), "Regional mirror selection: auto, global, or cn")
	fs.StringVar(&cfg.mirrorURL, "mirror-url", "", "Optional HTTPS mirror prefix for GitHub release downloads")
	fs.StringVar(&cfg.manifestURL, "manifest-url", "", "Direct URL to a signed manifest.json or app-manifest.json")
	fs.StringVar(&cfg.signatureURL, "signature-url", "", "Optional explicit URL to the detached Ed25519 .sig file (defaults to <manifest-url>.sig)")
	fs.StringVar(&cfg.feedURL, "feed-url", manifest.DefaultFeedURL, "Release feed base URL")
	fs.StringVar(&cfg.channel, "channel", "stable", "Release channel: stable, daily, latest, beta, or canary")
	fs.StringVar(&cfg.installDir, "install-dir", "", "Target installation directory (defaults to user-writable OS location)")
	fs.StringVar(&cfg.lingerHome, "linger-home", "", "LingerX home directory for region cache and audit records (default ~/.lingerx)")
	fs.StringVar(&cfg.auditFile, "audit-file", "", "Path to write transparent installation network audit JSON")
	fs.StringVar(&cfg.publicKeyFile, "public-key-file", "", "Optional Ed25519 SPKI PEM public key file overriding the built-in LingerX release key")
	fs.StringVar(&cfg.target, "target", manifest.HostTarget(), "Target platform (darwin-arm64, win32-x64, linux-x64)")
	fs.StringVar(&cfg.uiMode, "ui", string(ui.UIModeAuto), "Interaction mode: auto, cli, or native")
	fs.BoolVar(&cfg.dryRun, "dry-run", false, "Verify signed manifest and display the transparent network plan without downloading payloads")
	fs.BoolVar(&cfg.yes, "yes", false, "Skip confirmation prompts (unattended installation)")
	fs.BoolVar(&cfg.yes, "y", false, "Alias for --yes")
	fs.BoolVar(&cfg.jsonOutput, "json", false, "Emit machine-readable JSON output")
	fs.BoolVar(&cfg.launch, "launch", false, "Launch LingerX after verified installation completes")
	fs.BoolVar(&cfg.noShortcuts, "no-shortcuts", false, "Skip OS shortcut, desktop entry, and uninstall registry registration")
	fs.BoolVar(&cfg.allowLoopbackHTTP, "allow-loopback-http", false, "Permit plain HTTP strictly for loopback test servers (127.0.0.1, localhost, ::1)")
	fs.BoolVar(&cfg.disableProbe, "no-mirror-probe", false, "Skip auto mirror latency probing and keep manifest order")
	fs.BoolVar(&cfg.uninstall, "uninstall", false, "Remove the installed LingerX application files while preserving user data")
	fs.BoolVar(&cfg.showVersion, "version", false, "Print bootstrapper version and built-in Ed25519 public key fingerprint")

	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "mode" {
			cfg.modeExplicit = true
		}
	})
	return cfg, nil
}

func runCLI(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	cfg, err := parseFlags(args, stderr)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	builtInPub, pubErr := manifest.ParseEd25519PublicKeyPEM(manifest.DefaultPublicKeyPEM)
	builtInFP := "unavailable"
	if pubErr == nil {
		builtInFP = manifest.PublicKeyFingerprint(builtInPub)
	}

	if cfg.showVersion {
		if cfg.jsonOutput {
			_ = writeJSON(stdout, map[string]any{
				"name":                 "lingerx-installer",
				"version":              Version,
				"target":               manifest.HostTarget(),
				"publicKeyFingerprint": builtInFP,
			})
			return 0
		}
		_, _ = fmt.Fprintf(stdout, "lingerx-installer %s (%s)\n", Version, manifest.HostTarget())
		_, _ = fmt.Fprintf(stdout, "Ed25519 release public key SHA-256: %s\n", builtInFP)
		return 0
	}

	if cfg.uninstall {
		notes, uErr := installer.Uninstall(cfg.installDir)
		if uErr != nil {
			if cfg.jsonOutput {
				_ = writeJSON(stdout, map[string]any{"status": "failed", "error": uErr.Error()})
			} else {
				_, _ = fmt.Fprintf(stderr, "Uninstall failed: %v\n", uErr)
			}
			return 1
		}
		if cfg.jsonOutput {
			_ = writeJSON(stdout, map[string]any{"status": "uninstalled", "notes": notes})
		} else {
			for _, n := range notes {
				_, _ = fmt.Fprintln(stdout, n)
			}
		}
		return 0
	}

	mode, err := manifest.ParseInstallMode(cfg.mode)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "Error: %v\n", err)
		return 2
	}
	mirrorMode, err := mirror.ParseMode(cfg.mirrorMode)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "Error: %v\n", err)
		return 2
	}
	uiMode, err := ui.ParseUIMode(cfg.uiMode)
	if err != nil {
		_, _ = fmt.Fprintf(stderr, "Error: %v\n", err)
		return 2
	}
	if cfg.mirrorURL != "" && !mirror.IsValidMirrorPrefix(cfg.mirrorURL, cfg.allowLoopbackHTTP) {
		_, _ = fmt.Fprintf(stderr, "Error: invalid --mirror-url %q (must be a public HTTPS URL without credentials)\n", cfg.mirrorURL)
		return 2
	}

	var customPubPEM string
	if strings.TrimSpace(cfg.publicKeyFile) != "" {
		rawKey, readErr := os.ReadFile(cfg.publicKeyFile)
		if readErr != nil {
			_, _ = fmt.Fprintf(stderr, "Error: read --public-key-file: %v\n", readErr)
			return 2
		}
		customPubPEM = string(rawKey)
	}

	presenter := ui.NewPresenter(uiMode, cfg.jsonOutput)
	presenter.In = stdin
	presenter.Out = stdout
	presenter.Err = stderr
	presenter.PrintBanner(Version, builtInFP)

	if !cfg.yes && !cfg.dryRun && !cfg.modeExplicit && cfg.components == "" {
		chosenMode, promptErr := presenter.PromptMode(mode)
		if promptErr != nil {
			presenter.NotifyError(promptErr)
			return 1
		}
		mode = chosenMode
	}

	var requestedComponents []string
	if strings.TrimSpace(cfg.components) != "" {
		for _, part := range strings.Split(cfg.components, ",") {
			if trimmed := strings.TrimSpace(part); trimmed != "" {
				requestedComponents = append(requestedComponents, trimmed)
			}
		}
	}

	opts := installer.Options{
		InstallerVersion: Version,
		FeedURL:          cfg.feedURL,
		ManifestURL:      cfg.manifestURL,
		SignatureURL:     cfg.signatureURL,
		Channel:          cfg.channel,
		Mode:             mode,
		Components:       requestedComponents,
		MirrorMode:       mirrorMode,
		MirrorPrefix:     cfg.mirrorURL,
		Target:           cfg.target,
		InstallDir:       cfg.installDir,
		LingerHome:       cfg.lingerHome,
		AuditFile:        cfg.auditFile,
		PublicKeyPEM:     customPubPEM,
		DryRun:           cfg.dryRun,
		AutoApprove:      cfg.yes,
		Launch:           cfg.launch,
		SkipShortcuts:    cfg.noShortcuts,
		AllowLoopback:    cfg.allowLoopbackHTTP,
		DisableProbe:     cfg.disableProbe,
		OnStatus:         presenter.PrintStatus,
		OnPlan:           presenter.PrintPlan,
		Confirm:          presenter.ConfirmPlan,
		OnProgress:       presenter.PrintProgress,
		OnFailover:       presenter.PrintFailover,
		OnVerified:       presenter.PrintVerified,
	}

	res, err := installer.Run(ctx, opts)
	if err != nil {
		if cfg.jsonOutput {
			_ = writeJSON(stdout, map[string]any{
				"status": "failed",
				"error":  err.Error(),
			})
		} else {
			presenter.NotifyError(err)
		}
		return 1
	}

	if cfg.jsonOutput {
		_ = writeJSON(stdout, res)
		return 0
	}

	if res.DryRun {
		_, _ = fmt.Fprintf(stdout, "Dry run complete: verified %d component(s) (%s total). No files were downloaded or installed.\n",
			len(res.Plan.Components), audit.FormatBytes(res.Plan.TotalBytes))
		return 0
	}

	presenter.NotifyComplete(res.Version, res.InstallDir, res.AuditFile, res.PlatformNotes)
	return 0
}

func writeJSON(w io.Writer, value any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(value)
}
