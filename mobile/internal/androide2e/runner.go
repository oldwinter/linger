package androide2e

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Runner executes the full Android E2E verification suite against an attached
// emulator or physical device.
type Runner struct {
	Cfg          Config
	ADB          *ADB
	Log          io.Writer
	PollInterval time.Duration
	SettleDelay  time.Duration
	StartGateway func() (*Gateway, error)
}

// NewRunner creates a Runner with sensible defaults.
func NewRunner(cfg Config, runner CommandRunner, logOut io.Writer) *Runner {
	cfg = cfg.WithDefaults()
	if logOut == nil {
		logOut = os.Stdout
	}
	return &Runner{
		Cfg:          cfg,
		ADB:          NewADB(cfg.ADBPath, cfg.Serial, runner),
		Log:          logOut,
		PollInterval: 500 * time.Millisecond,
		SettleDelay:  750 * time.Millisecond,
		StartGateway: StartGateway,
	}
}

func (r *Runner) logf(format string, args ...any) {
	if r.Log != nil {
		_, _ = fmt.Fprintf(r.Log, "[android-e2e] "+format+"\n", args...)
	}
}

// Run executes all configured verification steps, writes artifacts (screenshots,
// UI XML dumps, logcat, report.json), and returns the Report plus an error if
// any mandatory step or fatal logcat check failed.
func (r *Runner) Run(ctx context.Context) (Report, error) {
	started := time.Now().UTC()
	rep := Report{
		StartedAt: started,
		PackageID: r.Cfg.PackageID,
		APKPath:   r.Cfg.APKPath,
		Passed:    true,
	}

	if err := os.MkdirAll(r.Cfg.ArtifactsDir, 0o755); err != nil {
		return rep, fmt.Errorf("create artifacts dir %s: %w", r.Cfg.ArtifactsDir, err)
	}

	var (
		screenW, screenH = 1080, 2400
		observedPIDs     []string
		runErrs          []error
	)

	recordPIDs := func(pids []string) {
		for _, p := range pids {
			p = strings.TrimSpace(p)
			if p != "" && !slices.Contains(observedPIDs, p) {
				observedPIDs = append(observedPIDs, p)
			}
		}
	}

	addStep := func(name string, fn func() (StepResult, error)) bool {
		stStart := time.Now()
		r.logf("==> %s", name)
		res, err := fn()
		res.Name = name
		res.DurationMs = time.Since(stStart).Milliseconds()
		if err != nil {
			res.Status = "failed"
			res.Error = err.Error()
			rep.Passed = false
			runErrs = append(runErrs, fmt.Errorf("%s: %w", name, err))
			r.logf("FAIL %s (%dms): %v", name, res.DurationMs, err)
			rep.Steps = append(rep.Steps, res)
			return false
		}
		if res.Status == "" {
			res.Status = "passed"
		}
		r.logf("PASS %s (%dms): %s", name, res.DurationMs, res.Detail)
		rep.Steps = append(rep.Steps, res)
		return true
	}

	// Optional animation suppression with automatic restoration.
	var savedAnim *AnimationScales
	defer func() {
		if savedAnim != nil {
			restoreCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			r.ADB.SetAnimationScales(restoreCtx, *savedAnim)
		}
	}()

	// Phase 1: Preflight device, ABI, and APK compatibility check.
	preflightOK := addStep("preflight", func() (StepResult, error) {
		devs, err := r.ADB.ListDevices(ctx)
		if err != nil {
			return StepResult{}, fmt.Errorf("adb devices: %w", err)
		}
		dev, err := SelectDevice(devs, r.Cfg.Serial)
		if err != nil {
			return StepResult{}, err
		}
		r.ADB.Serial = dev.Serial
		rep.Device.Serial = dev.Serial
		rep.Device.Model = dev.Model

		abi, err := r.ADB.GetProp(ctx, "ro.product.cpu.abi")
		if err != nil {
			return StepResult{}, fmt.Errorf("read device ABI: %w", err)
		}
		rep.Device.ABI = abi
		if apiLevel, err := r.ADB.GetProp(ctx, "ro.build.version.sdk"); err == nil {
			rep.Device.APILevel = apiLevel
		}
		if w, h, err := r.ADB.ScreenSize(ctx); err == nil {
			screenW, screenH = w, h
			rep.Device.ScreenSize = fmt.Sprintf("%dx%d", w, h)
		}

		metrics := map[string]string{
			"serial":    rep.Device.Serial,
			"abi":       rep.Device.ABI,
			"api_level": rep.Device.APILevel,
			"screen":    rep.Device.ScreenSize,
		}

		if !r.Cfg.SkipInstall {
			if strings.TrimSpace(r.Cfg.APKPath) == "" {
				return StepResult{Metrics: metrics}, errors.New("APK path is required unless --skip-install is set")
			}
			packagedABIs, err := VerifyAPKContainsABI(r.Cfg.APKPath, abi)
			if err != nil {
				return StepResult{Metrics: metrics}, err
			}
			metrics["apk_abis"] = strings.Join(packagedABIs, ",")
		}

		if r.Cfg.DisableAnimations {
			prev := r.ADB.GetAnimationScales(ctx)
			savedAnim = &prev
			r.ADB.SetAnimationScales(ctx, AnimationScales{Window: "0", Transition: "0", Animator: "0"})
		}

		return StepResult{
			Detail:  fmt.Sprintf("device=%s model=%s abi=%s api=%s screen=%s", rep.Device.Serial, rep.Device.Model, rep.Device.ABI, rep.Device.APILevel, rep.Device.ScreenSize),
			Metrics: metrics,
		}, nil
	})

	if !preflightOK {
		return r.finalizeReport(rep, runErrs)
	}

	// Phase 2: Install APK and verify AndroidManifest permissions + deep-link registration.
	installOK := addStep("install_and_manifest", func() (StepResult, error) {
		if !r.Cfg.SkipInstall {
			if err := r.ADB.InstallAPK(ctx, r.Cfg.APKPath); err != nil {
				return StepResult{}, err
			}
		}
		dumpsys, err := r.ADB.DumpsysPackage(ctx, r.Cfg.PackageID)
		if err != nil {
			return StepResult{}, fmt.Errorf("dumpsys package: %w", err)
		}
		if err := VerifyRequiredPermissions(dumpsys, RequiredPermissions); err != nil {
			return StepResult{}, err
		}
		for _, scheme := range RequiredURLSchemes {
			probeURI := scheme + "://pair?v=1"
			resolved, err := r.ADB.ResolveActivity(ctx, probeURI)
			if err != nil {
				return StepResult{}, fmt.Errorf("resolve deep link %s: %w", probeURI, err)
			}
			if err := VerifyResolvedActivity(resolved, r.Cfg.PackageID, r.Cfg.Activity); err != nil {
				return StepResult{}, fmt.Errorf("deep link %s: %w", probeURI, err)
			}
		}
		return StepResult{
			Detail: fmt.Sprintf("installed and verified %d permissions + %d URL schemes", len(RequiredPermissions), len(RequiredURLSchemes)),
		}, nil
	})

	if !installOK {
		return r.finalizeReport(rep, runErrs)
	}

	// Phase 3: Clean cold-launch smoke test + first-frame screenshot validation.
	coldLaunchOK := addStep("cold_launch_smoke", func() (StepResult, error) {
		_ = r.ADB.ForceStop(ctx, r.Cfg.PackageID)
		if !r.Cfg.KeepAppData {
			if err := r.ADB.ClearAppData(ctx, r.Cfg.PackageID); err != nil {
				return StepResult{}, fmt.Errorf("clear app data: %w", err)
			}
		}
		_ = r.ADB.ClearLogcat(ctx)

		if _, err := r.ADB.StartMain(ctx, r.Cfg.Component(), r.Cfg.AutomationSocket); err != nil {
			return StepResult{}, fmt.Errorf("start main activity: %w", err)
		}

		pids, err := r.waitForProcess(ctx, r.Cfg.StepTimeout)
		if err != nil {
			return StepResult{}, err
		}
		recordPIDs(pids)

		// Wait for Connect Hub or main navigation shell to appear in accessibility tree.
		// Do not include bare "LingerX" here because Android's ANR dialog title
		// ("LingerX isn't responding") would match it.
		startupLabels := LocalizedLabels("connect.scan_qr", "connect.no_active_host", "connect.qr_title", "tab.rooms", "tab.more")
		nodes, rawXML, err := r.waitForAnyNode(ctx, NodeQuery{ContainsTexts: startupLabels}, r.Cfg.StepTimeout)
		if err != nil {
			_, _ = r.captureArtifact(ctx, "01-cold-launch-failed", rawXML)
			return StepResult{}, fmt.Errorf("UI did not hydrate on cold launch: %w", err)
		}
		artifacts, stats, err := r.captureAndVerify(ctx, "01-cold-launch-connect-hub", rawXML)
		if err != nil {
			return StepResult{Artifacts: artifacts}, err
		}
		return StepResult{
			Detail:    fmt.Sprintf("pid=%s nodes=%d screen=%dx%d buckets=%d", strings.Join(pids, ","), len(nodes), stats.Width, stats.Height, stats.ColorBuckets),
			Artifacts: artifacts,
			Metrics: map[string]string{
				"pids":          strings.Join(pids, ","),
				"ui_nodes":      fmt.Sprintf("%d", len(nodes)),
				"color_buckets": fmt.Sprintf("%d", stats.ColorBuckets),
			},
		}, nil
	})

	// Phase 4: Camera runtime permission transitions (revoked -> granted) + Scan QR trigger.
	if coldLaunchOK {
		if r.Cfg.SkipCamera {
			rep.Steps = append(rep.Steps, StepResult{Name: "camera_permissions", Status: "skipped", Detail: "skipped by --skip-camera"})
		} else {
			addStep("camera_permissions", func() (StepResult, error) {
				var artifacts []string
				metrics := map[string]string{}

				// Step 4a: Ensure CAMERA permission is revoked and verify tap behavior.
				if err := r.ADB.RevokePermission(ctx, r.Cfg.PackageID, "android.permission.CAMERA"); err != nil {
					return StepResult{}, fmt.Errorf("revoke CAMERA permission: %w", err)
				}
				dumpsysRevoked, err := r.ADB.DumpsysPackage(ctx, r.Cfg.PackageID)
				if err != nil {
					return StepResult{}, err
				}
				if err := VerifyPermissionGrant(dumpsysRevoked, "android.permission.CAMERA", false); err != nil {
					return StepResult{}, fmt.Errorf("after pm revoke: %w", err)
				}

				// Revoking a runtime permission restarts the process on Android; relaunch cleanly.
				if _, err := r.ADB.StartMain(ctx, r.Cfg.Component(), r.Cfg.AutomationSocket); err != nil {
					return StepResult{}, fmt.Errorf("relaunch after revoke: %w", err)
				}
				pids, err := r.waitForProcess(ctx, r.Cfg.StepTimeout)
				if err != nil {
					return StepResult{}, err
				}
				recordPIDs(pids)

				scanLabels := LocalizedLabels("connect.scan_qr")
				scanNode, _, err := r.waitForNode(ctx, NodeQuery{
					ExactTexts:       scanLabels,
					PreferClickable:  true,
					RequireClickable: true,
				}, r.Cfg.StepTimeout)
				if err != nil {
					return StepResult{}, fmt.Errorf("find Scan QR button (revoked state): %w", err)
				}
				cx, cy := scanNode.Bounds.Center()
				if err := r.ADB.Tap(ctx, cx, cy); err != nil {
					return StepResult{}, fmt.Errorf("tap Scan QR (revoked state): %w", err)
				}

				uiWait := r.SettleDelay * 8
				if uiWait < 10*time.Millisecond {
					uiWait = 10 * time.Millisecond
				}
				if uiWait > 6*time.Second {
					uiWait = 6 * time.Second
				}

				// Wait deterministically for Android's runtime permission dialog or an
				// in-app modal to replace Connect Hub rather than relying on a fixed sleep.
				var nodesAfterRevokedTap []UINode
				var xmlAfterRevokedTap string
				dialogDeadline := time.Now().Add(uiWait)
				for {
					nodesAfterRevokedTap, xmlAfterRevokedTap, _ = r.dumpNodes(ctx)
					_, stillOnHub := FindNode(nodesAfterRevokedTap, NodeQuery{
						ExactTexts:       scanLabels,
						PreferClickable:  true,
						RequireClickable: true,
					})
					if IsPermissionDialogVisible(nodesAfterRevokedTap) || !stillOnHub || !time.Now().Before(dialogDeadline) {
						break
					}
					r.sleep(ctx, r.PollInterval)
				}

				arts, _, capErr := r.captureAndVerify(ctx, "02a-camera-revoked-tap", xmlAfterRevokedTap)
				artifacts = append(artifacts, arts...)
				if capErr != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, capErr
				}

				if IsPermissionDialogVisible(nodesAfterRevokedTap) {
					metrics["permission_dialog_observed"] = "true"
					if denyBtn, ok := FindPermissionDenyButton(nodesAfterRevokedTap); ok {
						dx, dy := denyBtn.Bounds.Center()
						_ = r.ADB.Tap(ctx, dx, dy)
					} else {
						_ = r.ADB.KeyEvent(ctx, "KEYCODE_BACK")
					}
					// Wait for system permission dialog to close before inspecting the app state.
					closeDeadline := time.Now().Add(uiWait)
					for time.Now().Before(closeDeadline) {
						r.sleep(ctx, r.PollInterval)
						postNodes, _, err := r.dumpNodes(ctx)
						if err == nil && !IsPermissionDialogVisible(postNodes) {
							break
						}
					}
				} else {
					metrics["permission_dialog_observed"] = "false"
				}

				if pids, err = r.waitForProcess(ctx, 10*time.Second); err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("app crashed after Scan QR (revoked): %w", err)
				}
				recordPIDs(pids)

				// If denying camera permission opened the in-app recovery modal
				// ("Camera Access Needed"), capture it and dismiss it reliably so
				// Connect Hub is foregrounded before the granted-state tap below.
				closeLabels := LocalizedLabels("common.close", "common.cancel", "nav.back")
				dismissTimeout := r.Cfg.StepTimeout / 2
				if dismissTimeout < 8*time.Second {
					dismissTimeout = 8 * time.Second
				}
				if dismissTimeout > 15*time.Second {
					dismissTimeout = 15 * time.Second
				}
				modalObserved, modalArts := r.dismissScannerOverlayToHub(ctx, scanLabels, closeLabels, "02a-camera-recovery-modal", dismissTimeout, true)
				artifacts = append(artifacts, modalArts...)
				if modalObserved {
					metrics["recovery_modal_observed"] = "true"
				} else {
					metrics["recovery_modal_observed"] = "false"
				}

				// Step 4b: Grant CAMERA permission and verify Scan QR works without crash.
				if err := r.ADB.GrantPermission(ctx, r.Cfg.PackageID, "android.permission.CAMERA"); err != nil {
					return StepResult{}, fmt.Errorf("grant CAMERA permission: %w", err)
				}
				dumpsysGranted, err := r.ADB.DumpsysPackage(ctx, r.Cfg.PackageID)
				if err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, err
				}
				if err := VerifyPermissionGrant(dumpsysGranted, "android.permission.CAMERA", true); err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("after pm grant: %w", err)
				}

				scanNode, _, err = r.waitForNode(ctx, NodeQuery{
					ExactTexts:       scanLabels,
					PreferClickable:  true,
					RequireClickable: true,
				}, r.Cfg.StepTimeout)
				if err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("find Scan QR button (granted state): %w", err)
				}
				cx, cy = scanNode.Bounds.Center()
				if err := r.ADB.Tap(ctx, cx, cy); err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tap Scan QR (granted state): %w", err)
				}

				// Wait briefly for the live QR scanner overlay to mount (or stay on hub in stub builds).
				var nodesAfterGrantedTap []UINode
				var xmlAfterGrantedTap string
				overlayDeadline := time.Now().Add(uiWait)
				for {
					r.sleep(ctx, r.PollInterval)
					nodesAfterGrantedTap, xmlAfterGrantedTap, _ = r.dumpNodes(ctx)
					_, stillOnHub := FindNode(nodesAfterGrantedTap, NodeQuery{
						ExactTexts:       scanLabels,
						PreferClickable:  true,
						RequireClickable: true,
					})
					if !stillOnHub || !time.Now().Before(overlayDeadline) {
						break
					}
				}

				arts2, _, capErr2 := r.captureAndVerify(ctx, "02b-camera-granted-tap", xmlAfterGrantedTap)
				artifacts = append(artifacts, arts2...)
				if capErr2 != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, capErr2
				}

				if pids, err = r.waitForProcess(ctx, 10*time.Second); err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("app crashed after Scan QR (granted): %w", err)
				}
				recordPIDs(pids)

				// Forward-compatible cleanup: if a full-screen QR scanner sheet is open,
				// close it reliably so subsequent deep-link pairing starts from Connect Hub.
				if _, stillOnHub := FindNode(nodesAfterGrantedTap, NodeQuery{
					ExactTexts:       scanLabels,
					PreferClickable:  true,
					RequireClickable: true,
				}); !stillOnHub {
					metrics["scanner_overlay_opened"] = "true"
					_, overlayArts := r.dismissScannerOverlayToHub(ctx, scanLabels, closeLabels, "", dismissTimeout, false)
					artifacts = append(artifacts, overlayArts...)
				} else {
					metrics["scanner_overlay_opened"] = "false"
				}

				return StepResult{
					Detail:    fmt.Sprintf("verified CAMERA revoke/grant + Scan QR trigger (dialog=%s, overlay=%s)", metrics["permission_dialog_observed"], metrics["scanner_overlay_opened"]),
					Artifacts: artifacts,
					Metrics:   metrics,
				}, nil
			})
		}
	}

	// Phase 5: End-to-end TLS 1.3 SPKI-pinned deep-link pairing via adb reverse.
	pairingOK := false
	if coldLaunchOK {
		if r.Cfg.SkipPairing {
			rep.Steps = append(rep.Steps, StepResult{Name: "pairing_deep_link_e2e", Status: "skipped", Detail: "skipped by --skip-pairing"})
		} else {
			pairingOK = addStep("pairing_deep_link_e2e", func() (StepResult, error) {
				gw, err := r.StartGateway()
				if err != nil {
					return StepResult{}, err
				}
				defer gw.Close()

				if err := r.ADB.ReverseTCP(ctx, gw.Port(), gw.Port()); err != nil {
					return StepResult{}, fmt.Errorf("adb reverse tcp:%d: %w", gw.Port(), err)
				}
				defer func() {
					cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					defer cancel()
					_ = r.ADB.RemoveReverseTCP(cleanCtx, gw.Port())
				}()

				if _, err := r.ADB.StartDeepLink(ctx, r.Cfg.Component(), gw.PairingURI()); err != nil {
					return StepResult{}, fmt.Errorf("deliver pairing deep link: %w", err)
				}
				r.sleep(ctx, r.SettleDelay)

				if pids, err := r.waitForProcess(ctx, 10*time.Second); err == nil {
					recordPIDs(pids)
				}

				pairBtnLabels := LocalizedLabels("connect.pair_link")
				pairBtn, rawXML, err := r.findOrScrollToNode(ctx, NodeQuery{
					ExactTexts:       pairBtnLabels,
					PreferClickable:  true,
					RequireClickable: true,
					MaxBottomY:       screenH * 88 / 100,
				}, screenW, screenH, 6)
				if err != nil {
					_, _ = r.captureArtifact(ctx, "03-deeplink-prefill-failed", rawXML)
					return StepResult{}, fmt.Errorf("locate Pair Link button after deep link: %w", err)
				}

				var artifacts []string
				artsPre, _, capErr := r.captureAndVerify(ctx, "03-deeplink-prefilled", rawXML)
				artifacts = append(artifacts, artsPre...)
				if capErr != nil {
					return StepResult{Artifacts: artifacts}, capErr
				}

				px, py := pairBtn.Bounds.Center()
				if err := r.ADB.Tap(ctx, px, py); err != nil {
					return StepResult{Artifacts: artifacts}, fmt.Errorf("tap Pair Link: %w", err)
				}

				// Wait for real TLS 1.3 pairing handshake + authenticated rooms load + SSE stream.
				if err := r.waitForCondition(ctx, r.Cfg.StepTimeout, func() bool {
					return gw.HasPaired() && gw.HasFetchedRooms() && gw.HasOpenedSSE()
				}); err != nil {
					_, failXML, _ := r.dumpNodes(ctx)
					artsFail, _ := r.captureArtifact(ctx, "04-pairing-timeout", failXML)
					artifacts = append(artifacts, artsFail...)
					return StepResult{Artifacts: artifacts}, fmt.Errorf(
						"gateway handshake incomplete (paired=%v, rooms=%v, sse=%v, observed=%v): %w",
						gw.HasPaired(), gw.HasFetchedRooms(), gw.HasOpenedSSE(), gw.RequestedEndpoints(), err,
					)
				}

				// Wait for seeded Room ("Product Launch") to render on device.
				_, roomsXML, err := r.waitForAnyNode(ctx, NodeQuery{
					ContainsTexts: []string{"Product Launch"},
				}, r.Cfg.StepTimeout)
				if err != nil {
					// Fallback: tap Rooms tab if navigation remained on More.
					_ = r.tapNavTab(ctx, "tab.rooms", screenH)
					_, roomsXML, err = r.waitForAnyNode(ctx, NodeQuery{
						ContainsTexts: []string{"Product Launch"},
					}, 10*time.Second)
				}
				if err != nil {
					artsFail, _ := r.captureArtifact(ctx, "04-paired-rooms-missing", roomsXML)
					artifacts = append(artifacts, artsFail...)
					return StepResult{Artifacts: artifacts}, fmt.Errorf("seeded room \"Product Launch\" not visible after pairing: %w", err)
				}

				artsRooms, stats, capErr := r.captureAndVerify(ctx, "04-paired-rooms", roomsXML)
				artifacts = append(artifacts, artsRooms...)
				if capErr != nil {
					return StepResult{Artifacts: artifacts}, capErr
				}

				return StepResult{
					Detail:    fmt.Sprintf("TLS 1.3 SPKI pair + rooms + SSE verified via adb reverse tcp:%d (buckets=%d)", gw.Port(), stats.ColorBuckets),
					Artifacts: artifacts,
					Metrics: map[string]string{
						"gateway_port": fmt.Sprintf("%d", gw.Port()),
						"short_fp":     gw.ShortFingerprint(),
						"paired":       "true",
						"rooms_loaded": "true",
						"sse_opened":   "true",
					},
				}, nil
			})
		}
	}

	// Phase 6: 5-Tab navigation smoke across Live, Work, Library, and More.
	if coldLaunchOK {
		if r.Cfg.SkipTabs {
			rep.Steps = append(rep.Steps, StepResult{Name: "tab_navigation", Status: "skipped", Detail: "skipped by --skip-tabs"})
		} else {
			addStep("tab_navigation", func() (StepResult, error) {
				type tabCheck struct {
					tabKey       string
					artifactName string
					expectKeys   []string
					extraTexts   []string
				}
				checks := []tabCheck{
					{
						tabKey:       "tab.live",
						artifactName: "05-tab-live",
						expectKeys:   []string{"live.tab.runs", "live.tab.approvals", "live.tab.compute", "live.tab.agents"},
					},
					{
						tabKey:       "tab.work",
						artifactName: "06-tab-work",
						expectKeys:   []string{"work.tab.issues", "work.tab.routines", "work.tab.pocket"},
					},
					{
						tabKey:       "tab.library",
						artifactName: "07-tab-library",
						expectKeys:   []string{"library.tab.docs", "library.tab.wiki", "library.tab.memory"},
					},
					{
						tabKey:       "tab.more",
						artifactName: "08-tab-more",
						expectKeys:   []string{"appearance.title", "settings.host.manage_hosts", "connect.scan_qr"},
						extraTexts:   []string{GatewayHostName},
					},
				}

				var artifacts []string
				visited := 0
				for _, tc := range checks {
					if err := r.tapNavTab(ctx, tc.tabKey, screenH); err != nil {
						return StepResult{Artifacts: artifacts}, fmt.Errorf("tap %s: %w", tc.tabKey, err)
					}
					r.sleep(ctx, r.SettleDelay)
					expectTexts := append(LocalizedLabels(tc.expectKeys...), tc.extraTexts...)
					_, rawXML, err := r.waitForAnyNode(ctx, NodeQuery{ContainsTexts: expectTexts}, 12*time.Second)
					if err != nil {
						failArts, _ := r.captureArtifact(ctx, tc.artifactName+"-failed", rawXML)
						artifacts = append(artifacts, failArts...)
						return StepResult{Artifacts: artifacts}, fmt.Errorf("tab %s expected content %v not visible: %w", tc.tabKey, expectTexts, err)
					}
					arts, _, capErr := r.captureAndVerify(ctx, tc.artifactName, rawXML)
					artifacts = append(artifacts, arts...)
					if capErr != nil {
						return StepResult{Artifacts: artifacts}, capErr
					}
					visited++
				}
				return StepResult{
					Detail:    fmt.Sprintf("navigated and pixel-verified %d tabs (paired=%v)", visited, pairingOK),
					Artifacts: artifacts,
				}, nil
			})
		}
	}

	// Phase 7: Logcat audit (always runs to archive diagnostics and catch crashes/panics/ANRs).
	addStep("logcat_audit", func() (StepResult, error) {
		if pids, err := r.ADB.PIDOf(ctx, r.Cfg.PackageID); err == nil {
			recordPIDs(pids)
		}
		fullLog, err := r.ADB.DumpLogcat(ctx)
		if err != nil {
			return StepResult{}, fmt.Errorf("dump logcat: %w", err)
		}
		fullPath := filepath.Join(r.Cfg.ArtifactsDir, "logcat-full.txt")
		_ = os.WriteFile(fullPath, []byte(fullLog), 0o644)

		audit := AnalyzeLogcat(fullLog, r.Cfg.PackageID, observedPIDs)
		appPath := filepath.Join(r.Cfg.ArtifactsDir, "logcat-app.txt")
		_ = os.WriteFile(appPath, []byte(strings.Join(audit.AppLines, "\n")+"\n"), 0o644)

		rep.FatalFindings = audit.FatalFindings
		rep.Warnings = audit.Warnings
		artifacts := []string{fullPath, appPath}

		if len(audit.FatalFindings) > 0 {
			return StepResult{
				Artifacts: artifacts,
				Metrics: map[string]string{
					"app_lines":      fmt.Sprintf("%d", len(audit.AppLines)),
					"fatal_findings": fmt.Sprintf("%d", len(audit.FatalFindings)),
					"warnings":       fmt.Sprintf("%d", len(audit.Warnings)),
				},
			}, fmt.Errorf("detected %d fatal crash/panic/ANR finding(s) in logcat: %s", len(audit.FatalFindings), audit.FatalFindings[0])
		}
		return StepResult{
			Detail:    fmt.Sprintf("zero fatal findings across %d app log lines (%d warnings)", len(audit.AppLines), len(audit.Warnings)),
			Artifacts: artifacts,
			Metrics: map[string]string{
				"app_lines":      fmt.Sprintf("%d", len(audit.AppLines)),
				"fatal_findings": "0",
				"warnings":       fmt.Sprintf("%d", len(audit.Warnings)),
			},
		}, nil
	})

	return r.finalizeReport(rep, runErrs)
}

func (r *Runner) finalizeReport(rep Report, runErrs []error) (Report, error) {
	rep.FinishedAt = time.Now().UTC()
	rep.DurationMs = rep.FinishedAt.Sub(rep.StartedAt).Milliseconds()
	if data, err := json.MarshalIndent(rep, "", "  "); err == nil {
		_ = os.WriteFile(filepath.Join(r.Cfg.ArtifactsDir, "report.json"), append(data, '\n'), 0o644)
	}
	return rep, errors.Join(runErrs...)
}

func (r *Runner) sleep(ctx context.Context, d time.Duration) {
	if d <= 0 {
		return
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

func (r *Runner) waitForProcess(ctx context.Context, timeout time.Duration) ([]string, error) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		pids, err := r.ADB.PIDOf(ctx, r.Cfg.PackageID)
		if err == nil && len(pids) > 0 {
			return pids, nil
		}
		r.sleep(ctx, r.PollInterval)
	}
	return nil, fmt.Errorf("process %s not running after %v", r.Cfg.PackageID, timeout)
}

func (r *Runner) waitForCondition(ctx context.Context, timeout time.Duration, check func() bool) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if check() {
			return nil
		}
		r.sleep(ctx, r.PollInterval)
	}
	if check() {
		return nil
	}
	return fmt.Errorf("condition not satisfied within %v", timeout)
}

func (r *Runner) dumpNodes(ctx context.Context) ([]UINode, string, error) {
	rawXML, err := r.ADB.DumpUIXML(ctx)
	if err != nil {
		return nil, "", err
	}
	nodes, err := ParseUIHierarchy(rawXML)
	return nodes, rawXML, err
}

func (r *Runner) waitForAnyNode(ctx context.Context, q NodeQuery, timeout time.Duration) ([]UINode, string, error) {
	deadline := time.Now().Add(timeout)
	var lastNodes []UINode
	var lastXML string
	var lastErr error
	for time.Now().Before(deadline) {
		nodes, rawXML, err := r.dumpNodes(ctx)
		if err == nil {
			lastNodes = nodes
			lastXML = rawXML
			if IsANRDialogVisible(nodes) {
				return nodes, rawXML, fmt.Errorf("Android ANR dialog visible while waiting for %v (visible: %v)", append(q.ExactTexts, q.ContainsTexts...), VisibleLabels(nodes, 15))
			}
			if _, ok := FindNode(nodes, q); ok {
				return nodes, rawXML, nil
			}
		} else {
			lastErr = err
		}
		r.sleep(ctx, r.PollInterval)
	}
	if len(lastNodes) > 0 {
		return lastNodes, lastXML, fmt.Errorf("timed out waiting for %v (visible: %v)", append(q.ExactTexts, q.ContainsTexts...), VisibleLabels(lastNodes, 15))
	}
	if lastErr != nil {
		return nil, lastXML, fmt.Errorf("timed out dumping UI hierarchy: %w", lastErr)
	}
	return nil, lastXML, fmt.Errorf("timed out waiting for UI elements")
}

func (r *Runner) waitForNode(ctx context.Context, q NodeQuery, timeout time.Duration) (UINode, string, error) {
	nodes, rawXML, err := r.waitForAnyNode(ctx, q, timeout)
	if err != nil {
		return UINode{}, rawXML, err
	}
	node, ok := FindNode(nodes, q)
	if !ok {
		return UINode{}, rawXML, fmt.Errorf("node matched during poll but vanished from hierarchy")
	}
	return node, rawXML, nil
}

func (r *Runner) findOrScrollToNode(ctx context.Context, q NodeQuery, screenW, screenH, maxSwipes int) (UINode, string, error) {
	var lastXML string
	var lastNodes []UINode
	for attempt := 0; attempt <= maxSwipes; attempt++ {
		nodes, rawXML, err := r.dumpNodes(ctx)
		if err == nil {
			lastNodes = nodes
			lastXML = rawXML
			if n, ok := FindNode(nodes, q); ok {
				return n, rawXML, nil
			}
		}
		if attempt < maxSwipes {
			_ = r.ADB.Swipe(ctx, screenW/2, screenH*72/100, screenW/2, screenH*28/100, 280)
			r.sleep(ctx, r.SettleDelay)
		}
	}
	return UINode{}, lastXML, fmt.Errorf("node %v not found after %d scrolls (visible: %v)", append(q.ExactTexts, q.ContainsTexts...), maxSwipes, VisibleLabels(lastNodes, 15))
}

func (r *Runner) tapNavTab(ctx context.Context, tabKey string, screenH int) error {
	labels := LocalizedLabels(tabKey)
	nodes, _, err := r.dumpNodes(ctx)
	if err != nil {
		return err
	}
	// Prefer bottom dock bar region on compact phones; fall back to full viewport for
	// landscape tablets and unfolded foldables using the left Navigation Rail.
	if n, ok := FindNode(nodes, NodeQuery{
		ExactTexts:      labels,
		PreferClickable: true,
		MinTopY:         screenH * 80 / 100,
	}); ok {
		cx, cy := n.Bounds.Center()
		return r.ADB.Tap(ctx, cx, cy)
	}
	if n, ok := FindNode(nodes, NodeQuery{
		ExactTexts:      labels,
		ContainsTexts:   labels,
		PreferClickable: true,
	}); ok {
		cx, cy := n.Bounds.Center()
		return r.ADB.Tap(ctx, cx, cy)
	}
	return fmt.Errorf("navigation tab %s (%v) not found (visible: %v)", tabKey, labels, VisibleLabels(nodes, 15))
}

func (r *Runner) dismissScannerOverlayToHub(ctx context.Context, scanLabels, closeLabels []string, capturePrefix string, timeout time.Duration, checkDelayedAppear bool) (bool, []string) {
	if timeout < 2*time.Second {
		timeout = 2 * time.Second
	}
	var artifacts []string
	observed := false
	captured := false
	confirmedHubOnce := false
	deadline := time.Now().Add(timeout)

	for attempt := 0; ; attempt++ {
		nodes, rawXML, err := r.dumpNodes(ctx)
		if err == nil {
			if IsPermissionDialogVisible(nodes) {
				if denyBtn, ok := FindPermissionDenyButton(nodes); ok {
					dx, dy := denyBtn.Bounds.Center()
					_ = r.ADB.Tap(ctx, dx, dy)
				} else {
					_ = r.ADB.KeyEvent(ctx, "KEYCODE_BACK")
				}
				r.sleep(ctx, r.PollInterval)
				if !time.Now().Before(deadline) {
					break
				}
				continue
			}

			_, onHub := FindNode(nodes, NodeQuery{
				ExactTexts:       scanLabels,
				PreferClickable:  true,
				RequireClickable: true,
			})
			if onHub {
				if !observed && checkDelayedAppear && !confirmedHubOnce {
					// Give Android's permission-denial callback one settle beat to mount
					// the in-app recovery modal before concluding none appeared.
					confirmedHubOnce = true
					r.sleep(ctx, r.SettleDelay)
					continue
				}
				break
			}

			observed = true
			if !captured && capturePrefix != "" {
				captured = true
				if artsModal, _, modalErr := r.captureAndVerify(ctx, capturePrefix, rawXML); modalErr == nil {
					artifacts = append(artifacts, artsModal...)
				}
				// Re-dump fresh bounds after screencap so layout transitions during
				// capture never cause a tap at stale Close button coordinates.
				if freshNodes, _, freshErr := r.dumpNodes(ctx); freshErr == nil {
					nodes = freshNodes
					if _, nowOnHub := FindNode(nodes, NodeQuery{
						ExactTexts:       scanLabels,
						PreferClickable:  true,
						RequireClickable: true,
					}); nowOnHub {
						break
					}
				}
			}

			closeBtn, ok := FindNode(nodes, NodeQuery{
				ExactTexts:       closeLabels,
				PreferClickable:  true,
				RequireClickable: true,
			})
			if !ok {
				closeBtn, ok = FindNode(nodes, NodeQuery{
					ExactTexts:      closeLabels,
					PreferClickable: true,
				})
			}
			if ok {
				bx, by := closeBtn.Bounds.Center()
				_ = r.ADB.Tap(ctx, bx, by)
			} else {
				_ = r.ADB.KeyEvent(ctx, "KEYCODE_BACK")
			}
			if ok && attempt > 0 && attempt%2 == 1 {
				r.sleep(ctx, r.SettleDelay)
				_ = r.ADB.KeyEvent(ctx, "KEYCODE_BACK")
			}
		}

		if !time.Now().Before(deadline) {
			break
		}
		r.sleep(ctx, r.SettleDelay)
	}
	return observed, artifacts
}

func (r *Runner) captureArtifact(ctx context.Context, name, rawXML string) ([]string, error) {
	var paths []string
	if strings.TrimSpace(rawXML) != "" {
		xmlPath := filepath.Join(r.Cfg.ArtifactsDir, name+".xml")
		if err := os.WriteFile(xmlPath, []byte(rawXML), 0o644); err == nil {
			paths = append(paths, xmlPath)
		}
	}
	pngBytes, err := r.ADB.ScreencapPNG(ctx)
	if err != nil {
		return paths, fmt.Errorf("capture screenshot %s: %w", name, err)
	}
	pngPath := filepath.Join(r.Cfg.ArtifactsDir, name+".png")
	if err := os.WriteFile(pngPath, pngBytes, 0o644); err != nil {
		return paths, fmt.Errorf("write screenshot %s: %w", pngPath, err)
	}
	paths = append(paths, pngPath)
	return paths, nil
}

func (r *Runner) captureAndVerify(ctx context.Context, name, rawXML string) ([]string, ScreenshotStats, error) {
	var paths []string
	if strings.TrimSpace(rawXML) != "" {
		xmlPath := filepath.Join(r.Cfg.ArtifactsDir, name+".xml")
		if err := os.WriteFile(xmlPath, []byte(rawXML), 0o644); err == nil {
			paths = append(paths, xmlPath)
		}
	}
	pngBytes, err := r.ADB.ScreencapPNG(ctx)
	if err != nil {
		return paths, ScreenshotStats{}, fmt.Errorf("capture screenshot %s: %w", name, err)
	}
	pngPath := filepath.Join(r.Cfg.ArtifactsDir, name+".png")
	if err := os.WriteFile(pngPath, pngBytes, 0o644); err != nil {
		return paths, ScreenshotStats{}, fmt.Errorf("write screenshot %s: %w", pngPath, err)
	}
	paths = append(paths, pngPath)

	stats, err := InspectScreenshotPNG(pngBytes)
	if err != nil {
		return paths, stats, fmt.Errorf("screenshot %s failed visual sanity check: %w", name, err)
	}
	return paths, stats, nil
}
