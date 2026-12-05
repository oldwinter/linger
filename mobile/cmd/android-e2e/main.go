// Command android-e2e runs the automated Android emulator and physical-device
// verification suite for LingerX Mobile over adb.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/oldwinter/linger/mobile/internal/androide2e"
)

func main() {
	var (
		flagADB               = flag.String("adb", "adb", "Path to adb executable")
		flagSerial            = flag.String("serial", os.Getenv("ANDROID_SERIAL"), "Target adb device serial (optional when only one device is attached)")
		flagAPK               = flag.String("apk", "", "Path to APK to install (required unless --skip-install)")
		flagArtifactsDir      = flag.String("artifacts-dir", ".artifacts/android-e2e", "Directory for screenshots, UI XML dumps, logcat, and report.json")
		flagPackageID         = flag.String("package", androide2e.PackageID, "Android applicationId")
		flagActivity          = flag.String("activity", androide2e.ActivityName, "Android launcher Activity class")
		flagStepTimeout       = flag.Duration("step-timeout", 30*time.Second, "Per-step wait timeout")
		flagRunTimeout        = flag.Duration("timeout", 6*time.Minute, "Overall suite timeout")
		flagSkipInstall       = flag.Bool("skip-install", false, "Use the already-installed APK on the target device")
		flagSkipCamera        = flag.Bool("skip-camera", false, "Skip camera runtime permission and Scan QR check")
		flagSkipPairing       = flag.Bool("skip-pairing", false, "Skip TLS 1.3 deep-link pairing check")
		flagSkipTabs          = flag.Bool("skip-tabs", false, "Skip 5-tab navigation sweep")
		flagSkipRoomChat      = flag.Bool("skip-room-chat", false, "Skip Rooms sort/organization and live Room Chat send/echo check")
		flagKeepAppData       = flag.Bool("keep-app-data", false, "Do not run pm clear before launching")
		flagDisableAnimations = flag.Bool("disable-animations", false, "Disable Android global animations during the run and restore afterward")
		flagAutomationSocket  = flag.String("automation-socket", "", "Optional MyGo abstract automation socket name (e.g. @lingerx) for debuggable builds")
		flagDryRun            = flag.Bool("dry-run", false, "Validate flags and print the planned E2E steps without calling adb")
		flagJSON              = flag.Bool("json", false, "Print the final report as JSON to stdout")
	)
	flag.Parse()

	cfg := androide2e.Config{
		ADBPath:           strings.TrimSpace(*flagADB),
		Serial:            strings.TrimSpace(*flagSerial),
		APKPath:           strings.TrimSpace(*flagAPK),
		ArtifactsDir:      strings.TrimSpace(*flagArtifactsDir),
		PackageID:         strings.TrimSpace(*flagPackageID),
		Activity:          strings.TrimSpace(*flagActivity),
		StepTimeout:       *flagStepTimeout,
		SkipInstall:       *flagSkipInstall,
		SkipCamera:        *flagSkipCamera,
		SkipPairing:       *flagSkipPairing,
		SkipTabs:          *flagSkipTabs,
		SkipRoomChat:      *flagSkipRoomChat,
		KeepAppData:       *flagKeepAppData,
		DisableAnimations: *flagDisableAnimations,
		AutomationSocket:  strings.TrimSpace(*flagAutomationSocket),
		DryRun:            *flagDryRun,
	}.WithDefaults()

	if cfg.DryRun {
		if !cfg.SkipInstall && cfg.APKPath != "" {
			if _, err := os.Stat(cfg.APKPath); err != nil {
				fmt.Fprintf(os.Stderr, "android-e2e dry-run: APK not found at %s: %v\n", cfg.APKPath, err)
				os.Exit(2)
			}
		}
		plan := map[string]any{
			"dry_run":            true,
			"adb":                cfg.ADBPath,
			"serial":             cfg.Serial,
			"apk":                cfg.APKPath,
			"package":            cfg.PackageID,
			"component":          cfg.Component(),
			"artifacts_dir":      cfg.ArtifactsDir,
			"step_timeout":       cfg.StepTimeout.String(),
			"skip_install":       cfg.SkipInstall,
			"skip_camera":        cfg.SkipCamera,
			"skip_pairing":       cfg.SkipPairing,
			"skip_tabs":          cfg.SkipTabs,
			"skip_room_chat":     cfg.SkipRoomChat,
			"disable_animations": cfg.DisableAnimations,
			"phases": []string{
				"preflight",
				"install_and_manifest",
				"cold_launch_smoke",
				"camera_permissions",
				"pairing_deep_link_e2e",
				"tab_navigation",
				"room_chat_e2e",
				"logcat_audit",
			},
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(plan)
		return
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, *flagRunTimeout)
	defer cancel()

	logOut := os.Stdout
	if *flagJSON {
		logOut = os.Stderr
	}

	runner := androide2e.NewRunner(cfg, nil, logOut)
	report, err := runner.Run(ctx)
	if *flagJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(report)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "android-e2e failed: %v\n", err)
		os.Exit(1)
	}
}
