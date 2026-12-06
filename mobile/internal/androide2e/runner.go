package androide2e

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Runner executes the full Android E2E verification suite against an attached
// emulator or physical device.
type Runner struct {
	Cfg            Config
	ADB            *ADB
	Log            io.Writer
	PollInterval   time.Duration
	SettleDelay    time.Duration
	StartGateway   func() (*Gateway, error)
	DialAutomation func(addr string, timeout time.Duration) (*AutomationClient, error)
	ChatPingText   string
}

// NewRunner creates a Runner with sensible defaults.
func NewRunner(cfg Config, runner CommandRunner, logOut io.Writer) *Runner {
	cfg = cfg.WithDefaults()
	if logOut == nil {
		logOut = os.Stdout
	}
	return &Runner{
		Cfg:            cfg,
		ADB:            NewADB(cfg.ADBPath, cfg.Serial, runner),
		Log:            logOut,
		PollInterval:   500 * time.Millisecond,
		SettleDelay:    750 * time.Millisecond,
		StartGateway:   StartGateway,
		DialAutomation: DialAutomationTCP,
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
				scanQuery := NodeQuery{
					ExactTexts:       scanLabels,
					PreferClickable:  true,
					RequireClickable: true,
				}
				scanNode, failXML, err := r.waitForNode(ctx, scanQuery, r.Cfg.StepTimeout)
				if err != nil {
					artsFail, _ := r.captureArtifact(ctx, "02a-camera-revoked-find-failed", failXML)
					artifacts = append(artifacts, artsFail...)
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("find Scan QR button (revoked state): %w", err)
				}
				tappedRevokedBounds := scanNode.Bounds
				cx, cy := scanNode.Bounds.Center()
				if err := r.ADB.Tap(ctx, cx, cy); err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tap Scan QR (revoked state): %w", err)
				}

				uiWait := r.SettleDelay * 12
				if uiWait < 10*time.Millisecond {
					uiWait = 10 * time.Millisecond
				}
				if uiWait > 10*time.Second {
					uiWait = 10 * time.Second
				}

				// Wait deterministically for Android's runtime permission dialog or a settled
				// in-app modal to replace Connect Hub. Ignore transient dump failures,
				// mid-transition empty accessibility trees (e.g. Null child dumps while
				// GrantPermissionsActivity launches), and the intermediate
				// PhaseRequestingPermission spinner. Re-tap if an async banner (such as the
				// update banner) shifted Scan QR Code before the initial tap landed.
				requestingPermLabels := LocalizedLabels("connect.qr_requesting_perm")
				var nodesAfterRevokedTap []UINode
				var xmlAfterRevokedTap string
				revokedLayoutRetries := 0
				dialogDeadline := time.Now().Add(uiWait)
				for {
					r.sleep(ctx, r.PollInterval)
					nodes, rawXML, dumpErr := r.dumpNodes(ctx)
					if dumpErr == nil {
						if IsANRDialogVisible(nodes) {
							artsFail, _ := r.captureArtifact(ctx, "02a-camera-revoked-anr", rawXML)
							artifacts = append(artifacts, artsFail...)
							return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("Android ANR dialog visible after Scan QR (revoked): %v", VisibleLabels(nodes, 15))
						}
						if IsPermissionDialogVisible(nodes) {
							nodesAfterRevokedTap = nodes
							xmlAfterRevokedTap = rawXML
							break
						}
						if HasVisibleContent(nodes) {
							nodesAfterRevokedTap = nodes
							xmlAfterRevokedTap = rawXML
							curScan, stillOnHub := FindNode(nodes, scanQuery)
							if !stillOnHub {
								if _, requesting := FindNode(nodes, NodeQuery{ContainsTexts: requestingPermLabels}); !requesting {
									break
								}
							} else if curScan.Bounds != tappedRevokedBounds && revokedLayoutRetries < 2 {
								tappedRevokedBounds = curScan.Bounds
								revokedLayoutRetries++
								rx, ry := curScan.Bounds.Center()
								_ = r.ADB.Tap(ctx, rx, ry)
							}
						} else if len(nodesAfterRevokedTap) == 0 {
							nodesAfterRevokedTap = nodes
							xmlAfterRevokedTap = rawXML
						}
					}
					if !time.Now().Before(dialogDeadline) {
						break
					}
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
				dismissRes, dismissErr := r.dismissScannerOverlayToHub(ctx, scanLabels, closeLabels, "02a-camera-recovery-modal", dismissTimeout, true)
				artifacts = append(artifacts, dismissRes.artifacts...)
				if dismissRes.permissionDialogObserved {
					metrics["permission_dialog_observed"] = "true"
				}
				if dismissRes.overlayObserved {
					metrics["recovery_modal_observed"] = "true"
				} else {
					metrics["recovery_modal_observed"] = "false"
				}
				if dismissErr != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, dismissErr
				}

				// Step 4b: Grant CAMERA permission and verify Scan QR works without crash.
				if err := r.ADB.GrantPermission(ctx, r.Cfg.PackageID, "android.permission.CAMERA"); err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("grant CAMERA permission: %w", err)
				}
				dumpsysGranted, err := r.ADB.DumpsysPackage(ctx, r.Cfg.PackageID)
				if err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, err
				}
				if err := VerifyPermissionGrant(dumpsysGranted, "android.permission.CAMERA", true); err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("after pm grant: %w", err)
				}

				// Ensure the app is alive and foregrounded before looking for Scan QR Code
				// (Android permission changes or modal teardown can leave the Activity
				// backgrounded or recreated with an empty accessibility window).
				if err := r.ensureAppForeground(ctx, r.Cfg.StepTimeout, recordPIDs); err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("foreground app after pm grant: %w", err)
				}

				scanNode, failXML, err = r.waitForNode(ctx, scanQuery, r.Cfg.StepTimeout)
				if err != nil {
					artsFail, _ := r.captureArtifact(ctx, "02b-camera-granted-find-failed", failXML)
					artifacts = append(artifacts, artsFail...)
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("find Scan QR button (granted state): %w", err)
				}
				tappedGrantedBounds := scanNode.Bounds
				cx, cy = scanNode.Bounds.Center()
				if err := r.ADB.Tap(ctx, cx, cy); err != nil {
					return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tap Scan QR (granted state): %w", err)
				}

				// Wait for the live QR scanner overlay to mount (or stay on hub in stub builds),
				// ignoring transient dump errors and mid-transition empty accessibility trees.
				// On SwiftShader emulators, attaching CameraX PreviewView under MyGo's
				// translucent SurfaceView hole can take 14-20s for the first committed frame.
				grantedOverlayWait := r.SettleDelay * 30
				if grantedOverlayWait < 10*time.Millisecond {
					grantedOverlayWait = 10 * time.Millisecond
				}
				if grantedOverlayWait > 22*time.Second {
					grantedOverlayWait = 22 * time.Second
				}
				var nodesAfterGrantedTap []UINode
				var xmlAfterGrantedTap string
				grantedLayoutRetries := 0
				overlayDeadline := time.Now().Add(grantedOverlayWait)
				for {
					r.sleep(ctx, r.PollInterval)
					nodes, rawXML, dumpErr := r.dumpNodes(ctx)
					if dumpErr == nil {
						if IsANRDialogVisible(nodes) {
							artsFail, _ := r.captureArtifact(ctx, "02b-camera-granted-anr", rawXML)
							artifacts = append(artifacts, artsFail...)
							return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("Android ANR dialog visible after Scan QR (granted): %v", VisibleLabels(nodes, 15))
						}
						if HasVisibleContent(nodes) {
							nodesAfterGrantedTap = nodes
							xmlAfterGrantedTap = rawXML
							curScan, stillOnHub := FindNode(nodes, scanQuery)
							if !stillOnHub {
								break
							}
							if curScan.Bounds != tappedGrantedBounds && grantedLayoutRetries < 2 {
								tappedGrantedBounds = curScan.Bounds
								grantedLayoutRetries++
								rx, ry := curScan.Bounds.Center()
								_ = r.ADB.Tap(ctx, rx, ry)
							}
						} else if len(nodesAfterGrantedTap) == 0 {
							nodesAfterGrantedTap = nodes
							xmlAfterGrantedTap = rawXML
						}
					}
					if !time.Now().Before(overlayDeadline) {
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
				if _, stillOnHub := FindNode(nodesAfterGrantedTap, scanQuery); !stillOnHub {
					metrics["scanner_overlay_opened"] = "true"
					overlayRes, overlayErr := r.dismissScannerOverlayToHub(ctx, scanLabels, closeLabels, "", dismissTimeout, false)
					artifacts = append(artifacts, overlayRes.artifacts...)
					if overlayErr != nil {
						return StepResult{Artifacts: artifacts, Metrics: metrics}, overlayErr
					}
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
	// Keep the paired local gateway and adb reverse alive across Phase 6
	// (tab_navigation) and Phase 7 (room_chat_e2e) when pairing succeeds so SSE
	// stays healthy and live sidebar-organization / message POSTs hit the same gateway.
	var (
		activeGateway  *Gateway
		cleanupGateway func()
	)
	defer func() {
		if cleanupGateway != nil {
			cleanupGateway()
		}
	}()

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
				teardown := func() {
					gw.Close()
					cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					defer cancel()
					_ = r.ADB.RemoveReverseTCP(cleanCtx, gw.Port())
				}
				keepAlive := false
				defer func() {
					if !keepAlive {
						teardown()
					}
				}()

				if err := r.ADB.ReverseTCP(ctx, gw.Port(), gw.Port()); err != nil {
					return StepResult{}, fmt.Errorf("adb reverse tcp:%d: %w", gw.Port(), err)
				}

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

				keepAlive = true
				activeGateway = gw
				cleanupGateway = teardown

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
				autoClient, closeAuto := r.openAutomationClient(ctx)
				defer closeAuto()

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
				metrics := map[string]string{
					"paired": fmt.Sprintf("%v", pairingOK),
				}
				if autoClient != nil {
					metrics["automation_client_connected"] = "true"
				}
				visited := 0
				totalEmptyPolls := 0
				totalRetaps := 0
				recoveredTabs := 0
				lastRecoveryChannel := ""

				tabTimeout := r.Cfg.StepTimeout
				for _, tc := range checks {
					if err := r.tapNavTab(ctx, tc.tabKey, screenH); err != nil {
						return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tap %s: %w", tc.tabKey, err)
					}
					r.sleep(ctx, r.SettleDelay)
					expectTexts := append(LocalizedLabels(tc.expectKeys...), tc.extraTexts...)
					waitRes, err := r.waitForTabContent(ctx, tc.tabKey, NodeQuery{ContainsTexts: expectTexts}, screenH, tabTimeout, autoClient)
					totalEmptyPolls += waitRes.emptyTreePolls
					totalRetaps += waitRes.retapCount
					if waitRes.recoveryChannel != "" {
						recoveredTabs++
						lastRecoveryChannel = waitRes.recoveryChannel
					}
					if totalEmptyPolls > 0 {
						metrics["empty_tree_polls"] = fmt.Sprintf("%d", totalEmptyPolls)
					}
					if totalRetaps > 0 {
						metrics["tab_retap_count"] = fmt.Sprintf("%d", totalRetaps)
					}
					if recoveredTabs > 0 {
						metrics["uiautomator_empty_tree_recovered"] = "true"
						metrics["recovery_channel"] = lastRecoveryChannel
					}
					if err != nil {
						failArts, _ := r.captureArtifact(ctx, tc.artifactName+"-failed", waitRes.rawXML)
						artifacts = append(artifacts, failArts...)
						if len(waitRes.autoNodes) > 0 {
							if p := r.writeAutomationTreeArtifact(tc.artifactName+"-failed", waitRes.autoNodes); p != "" {
								artifacts = append(artifacts, p)
							}
						}
						return StepResult{Artifacts: artifacts, Metrics: metrics}, fmt.Errorf("tab %s expected content %v not visible: %w", tc.tabKey, expectTexts, err)
					}
					if len(waitRes.autoNodes) > 0 {
						if p := r.writeAutomationTreeArtifact(tc.artifactName, waitRes.autoNodes); p != "" {
							artifacts = append(artifacts, p)
						}
					}
					arts, _, capErr := r.captureAndVerify(ctx, tc.artifactName, waitRes.rawXML)
					artifacts = append(artifacts, arts...)
					if capErr != nil {
						return StepResult{Artifacts: artifacts, Metrics: metrics}, capErr
					}
					visited++
					metrics["tabs_visited"] = fmt.Sprintf("%d", visited)
				}
				detail := fmt.Sprintf("navigated and pixel-verified %d tabs (paired=%v)", visited, pairingOK)
				if recoveredTabs > 0 {
					detail += fmt.Sprintf(", recovered %d tab(s) from %d empty accessibility dump(s) via %s", recoveredTabs, totalEmptyPolls, lastRecoveryChannel)
				}
				return StepResult{
					Detail:    detail,
					Artifacts: artifacts,
					Metrics:   metrics,
				}, nil
			})
		}
	}

	// Phase 7: End-to-end Rooms sort/organization toggle + Room Chat history & live message send/echo.
	if coldLaunchOK {
		switch {
		case r.Cfg.SkipRoomChat:
			rep.Steps = append(rep.Steps, StepResult{Name: "room_chat_e2e", Status: "skipped", Detail: "skipped by --skip-room-chat"})
		case !pairingOK || activeGateway == nil:
			rep.Steps = append(rep.Steps, StepResult{Name: "room_chat_e2e", Status: "skipped", Detail: "skipped (requires active paired gateway)"})
		default:
			addStep("room_chat_e2e", func() (StepResult, error) {
				return r.runRoomChatStep(ctx, activeGateway, screenW, screenH, started)
			})
		}
	}

	// Tear down the paired mock gateway and adb reverse cleanly before logcat audit.
	if cleanupGateway != nil {
		cleanupGateway()
		cleanupGateway = nil
		activeGateway = nil
	}

	// Phase 8: Logcat audit (always runs to archive diagnostics and catch crashes/panics/ANRs).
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
		vis := VisibleLabels(lastNodes, 15)
		if len(vis) == 0 {
			return lastNodes, lastXML, fmt.Errorf("timed out waiting for %v (visible: %v, packages: %v)", append(q.ExactTexts, q.ContainsTexts...), vis, VisiblePackages(lastNodes, 5))
		}
		return lastNodes, lastXML, fmt.Errorf("timed out waiting for %v (visible: %v)", append(q.ExactTexts, q.ContainsTexts...), vis)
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

func findNavTabNode(nodes []UINode, labels []string, screenH int) (UINode, bool) {
	// Prefer bottom dock bar region on compact phones; fall back to full viewport for
	// landscape tablets and unfolded foldables using the left Navigation Rail.
	if n, ok := FindNode(nodes, NodeQuery{
		ExactTexts:      labels,
		PreferClickable: true,
		MinTopY:         screenH * 80 / 100,
	}); ok {
		return n, true
	}
	return FindNode(nodes, NodeQuery{
		ExactTexts:      labels,
		ContainsTexts:   labels,
		PreferClickable: true,
	})
}

func (r *Runner) tapNavTab(ctx context.Context, tabKey string, screenH int) error {
	labels := LocalizedLabels(tabKey)
	waitBudget := r.Cfg.StepTimeout / 3
	if waitBudget < 2*time.Second {
		waitBudget = 2 * time.Second
	}
	if waitBudget > 10*time.Second {
		waitBudget = 10 * time.Second
	}
	deadline := time.Now().Add(waitBudget)
	var lastNodes []UINode
	var lastErr error

	for {
		nodes, _, err := r.dumpNodes(ctx)
		if err == nil {
			lastNodes = nodes
			if IsANRDialogVisible(nodes) {
				return fmt.Errorf("Android ANR dialog visible while locating navigation tab %s (visible: %v)", tabKey, VisibleLabels(nodes, 15))
			}
			if n, ok := findNavTabNode(nodes, labels, screenH); ok {
				cx, cy := n.Bounds.Center()
				return r.ADB.Tap(ctx, cx, cy)
			}
			// Retry transient empty accessibility trees (Null child dumps) before failing.
			if HasVisibleContent(nodes) {
				return fmt.Errorf("navigation tab %s (%v) not found (visible: %v)", tabKey, labels, VisibleLabels(nodes, 15))
			}
		} else {
			lastErr = err
		}
		if !time.Now().Before(deadline) {
			break
		}
		r.sleep(ctx, r.PollInterval)
	}
	if len(lastNodes) > 0 {
		vis := VisibleLabels(lastNodes, 15)
		if len(vis) == 0 {
			return fmt.Errorf("navigation tab %s (%v) not found (visible: %v, packages: %v)", tabKey, labels, vis, VisiblePackages(lastNodes, 5))
		}
		return fmt.Errorf("navigation tab %s (%v) not found (visible: %v)", tabKey, labels, vis)
	}
	if lastErr != nil {
		return lastErr
	}
	return fmt.Errorf("navigation tab %s (%v) not found", tabKey, labels)
}

type tabWaitResult struct {
	nodes           []UINode
	rawXML          string
	emptyTreePolls  int
	retapCount      int
	recoveryChannel string // "", "uiautomator", "automation_client"
	autoNodes       []AutomationNode
}

// waitForTabContent waits deterministically for a destination tab's expected UI
// content while handling Android API 34 aosp_atd transient/sustained empty
// accessibility trees (Null child / visible: []), dropped tab taps on shifting
// layouts, ANR/crash fail-fast, and strict dual-channel verification via MyGo's
// in-process AutomationClient when available. It never passes unconditionally on
// an empty tree.
func (r *Runner) waitForTabContent(
	ctx context.Context,
	tabKey string,
	q NodeQuery,
	screenH int,
	timeout time.Duration,
	autoClient *AutomationClient,
) (tabWaitResult, error) {
	if timeout <= 0 {
		timeout = r.Cfg.StepTimeout
	}
	deadline := time.Now().Add(timeout)
	tabLabels := LocalizedLabels(tabKey)
	emptyBackoff := r.PollInterval * 2
	if emptyBackoff > 1500*time.Millisecond {
		emptyBackoff = 1500 * time.Millisecond
	}
	if emptyBackoff <= 0 {
		emptyBackoff = r.PollInterval
	}

	var (
		res                     tabWaitResult
		lastNodes               []UINode
		lastErr                 error
		consecutiveEmpty        int
		nonMatchingVisiblePolls int
		focusNudged             bool
	)

	checkProcessAlive := func() error {
		pids, pidErr := r.ADB.PIDOf(ctx, r.Cfg.PackageID)
		if pidErr != nil || len(pids) == 0 {
			return fmt.Errorf("app process %s exited while navigating to %s", r.Cfg.PackageID, tabKey)
		}
		return nil
	}

	verifyViaAutomation := func() ([]UINode, []AutomationNode, bool) {
		if autoClient == nil {
			return nil, nil, false
		}
		aNodes, aErr := autoClient.Tree()
		if aErr != nil || len(aNodes) == 0 {
			return nil, nil, false
		}
		uiNodes := AutomationNodesToUINodes(aNodes, r.Cfg.PackageID)
		_, matched := FindNode(uiNodes, q)
		return uiNodes, aNodes, matched
	}

	for {
		nodes, rawXML, err := r.dumpNodes(ctx)
		if err == nil {
			lastNodes = nodes
			res.rawXML = rawXML

			if IsANRDialogVisible(nodes) {
				res.nodes = nodes
				return res, fmt.Errorf("Android ANR dialog visible while waiting for %v (visible: %v)", append(q.ExactTexts, q.ContainsTexts...), VisibleLabels(nodes, 15))
			}

			if _, ok := FindNode(nodes, q); ok {
				res.nodes = nodes
				if res.emptyTreePolls > 0 {
					res.recoveryChannel = "uiautomator"
				}
				return res, nil
			}

			if !HasPackage(nodes, r.Cfg.PackageID) {
				if aliveErr := checkProcessAlive(); aliveErr != nil {
					res.nodes = nodes
					return res, aliveErr
				}
				if !focusNudged {
					focusNudged = true
					_, _ = r.ADB.StartMain(ctx, r.Cfg.Component(), r.Cfg.AutomationSocket)
					r.sleep(ctx, r.SettleDelay)
					if time.Now().Before(deadline) {
						continue
					}
					break
				}
			}

			if !HasVisibleContent(nodes) {
				res.emptyTreePolls++
				consecutiveEmpty++
				nonMatchingVisiblePolls = 0

				if consecutiveEmpty >= 2 {
					if aliveErr := checkProcessAlive(); aliveErr != nil {
						res.nodes = nodes
						return res, aliveErr
					}
					if uiNodes, aNodes, matched := verifyViaAutomation(); len(aNodes) > 0 {
						res.autoNodes = aNodes
						if matched {
							res.nodes = uiNodes
							res.recoveryChannel = "automation_client"
							return res, nil
						}
					}
				}
				if !time.Now().Before(deadline) {
					break
				}
				r.sleep(ctx, emptyBackoff)
				continue
			}

			// Tree is live and populated with app content, but expected tab content is not present yet.
			consecutiveEmpty = 0
			nonMatchingVisiblePolls++
			if HasPackage(nodes, r.Cfg.PackageID) && nonMatchingVisiblePolls >= 2 && res.retapCount < 2 {
				if tabNode, ok := findNavTabNode(nodes, tabLabels, screenH); ok {
					res.retapCount++
					nonMatchingVisiblePolls = 0
					tx, ty := tabNode.Bounds.Center()
					_ = r.ADB.Tap(ctx, tx, ty)
					if !time.Now().Before(deadline) {
						break
					}
					r.sleep(ctx, r.SettleDelay)
					continue
				}
			}
		} else {
			lastErr = err
			res.emptyTreePolls++
			consecutiveEmpty++
			nonMatchingVisiblePolls = 0

			if consecutiveEmpty >= 2 {
				if aliveErr := checkProcessAlive(); aliveErr != nil {
					res.nodes = lastNodes
					return res, aliveErr
				}
				if uiNodes, aNodes, matched := verifyViaAutomation(); len(aNodes) > 0 {
					res.autoNodes = aNodes
					if matched {
						res.nodes = uiNodes
						res.recoveryChannel = "automation_client"
						return res, nil
					}
				}
			}
			if !time.Now().Before(deadline) {
				break
			}
			r.sleep(ctx, emptyBackoff)
			continue
		}

		if !time.Now().Before(deadline) {
			break
		}
		r.sleep(ctx, r.PollInterval)
	}

	// Final strict check via AutomationClient if UIAutomator remained empty/errored.
	if autoClient != nil && (len(lastNodes) == 0 || !HasVisibleContent(lastNodes)) {
		if aliveErr := checkProcessAlive(); aliveErr != nil {
			res.nodes = lastNodes
			return res, aliveErr
		}
		if uiNodes, aNodes, matched := verifyViaAutomation(); len(aNodes) > 0 {
			res.autoNodes = aNodes
			if matched {
				res.nodes = uiNodes
				res.recoveryChannel = "automation_client"
				return res, nil
			}
		}
	}

	res.nodes = lastNodes
	wantTexts := append(append([]string(nil), q.ExactTexts...), q.ContainsTexts...)
	if len(res.autoNodes) > 0 {
		autoVis := VisibleLabels(AutomationNodesToUINodes(res.autoNodes, r.Cfg.PackageID), 15)
		return res, fmt.Errorf("timed out waiting for %v (visible: %v, packages: %v, empty_tree_polls: %d, automation_visible: %v)",
			wantTexts, VisibleLabels(lastNodes, 15), VisiblePackages(lastNodes, 5), res.emptyTreePolls, autoVis)
	}
	if len(lastNodes) > 0 {
		vis := VisibleLabels(lastNodes, 15)
		if len(vis) == 0 {
			return res, fmt.Errorf("timed out waiting for %v (visible: %v, packages: %v, empty_tree_polls: %d)",
				wantTexts, vis, VisiblePackages(lastNodes, 5), res.emptyTreePolls)
		}
		return res, fmt.Errorf("timed out waiting for %v (visible: %v)", wantTexts, vis)
	}
	if lastErr != nil {
		return res, fmt.Errorf("timed out dumping UI hierarchy: %w", lastErr)
	}
	return res, fmt.Errorf("timed out waiting for UI elements")
}

func (r *Runner) openAutomationClient(ctx context.Context) (*AutomationClient, func()) {
	sock := strings.TrimSpace(r.Cfg.AutomationSocket)
	if sock == "" {
		return nil, func() {}
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, func() {}
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	if err := r.ADB.ForwardTCPToAbstract(ctx, port, sock); err != nil {
		return nil, func() {}
	}
	removeForward := func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = r.ADB.RemoveForwardTCP(cleanCtx, port)
	}

	dialFn := r.DialAutomation
	if dialFn == nil {
		dialFn = DialAutomationTCP
	}
	dialTimeout := r.Cfg.StepTimeout
	if dialTimeout <= 0 || dialTimeout > 5*time.Second {
		dialTimeout = 5 * time.Second
	}
	client, err := dialFn(fmt.Sprintf("127.0.0.1:%d", port), dialTimeout)
	if err != nil {
		removeForward()
		return nil, func() {}
	}
	return client, func() {
		client.Close()
		removeForward()
	}
}

func (r *Runner) writeAutomationTreeArtifact(name string, nodes []AutomationNode) string {
	data, err := json.MarshalIndent(nodes, "", "  ")
	if err != nil {
		return ""
	}
	p := filepath.Join(r.Cfg.ArtifactsDir, name+"-automation-tree.json")
	if err := os.WriteFile(p, append(data, '\n'), 0o600); err != nil {
		return ""
	}
	return p
}

// ensureAppForeground verifies that the target app process is alive and its
// window is currently foregrounded with visible accessibility content,
// relaunching the main Activity via `am start` if it was restarted, backgrounded,
// or left on an empty window.
func (r *Runner) ensureAppForeground(ctx context.Context, timeout time.Duration, recordPIDs func([]string)) error {
	pids, pidErr := r.ADB.PIDOf(ctx, r.Cfg.PackageID)
	if pidErr == nil && len(pids) > 0 {
		recordPIDs(pids)
		if nodes, _, err := r.dumpNodes(ctx); err == nil && HasPackage(nodes, r.Cfg.PackageID) && HasVisibleContent(nodes) {
			return nil
		}
	}
	if _, err := r.ADB.StartMain(ctx, r.Cfg.Component(), r.Cfg.AutomationSocket); err != nil {
		return fmt.Errorf("start main activity: %w", err)
	}
	pids, err := r.waitForProcess(ctx, timeout)
	if err != nil {
		return err
	}
	recordPIDs(pids)
	return nil
}

type dismissOverlayResult struct {
	overlayObserved          bool
	permissionDialogObserved bool
	reachedHub               bool
	artifacts                []string
}

func (r *Runner) dismissScannerOverlayToHub(ctx context.Context, scanLabels, closeLabels []string, capturePrefix string, timeout time.Duration, checkDelayedAppear bool) (dismissOverlayResult, error) {
	if timeout < 2*time.Second {
		timeout = 2 * time.Second
	}
	var res dismissOverlayResult
	captured := false
	confirmedHubOnce := false
	closeTapsSinceBack := 0
	backKeyAttempts := 0
	relaunchAttempts := 0
	scanQuery := NodeQuery{
		ExactTexts:       scanLabels,
		PreferClickable:  true,
		RequireClickable: true,
	}
	deadline := time.Now().Add(timeout)

	for {
		nodes, rawXML, err := r.dumpNodes(ctx)
		if err == nil {
			if IsANRDialogVisible(nodes) {
				return res, fmt.Errorf("Android ANR dialog visible while dismissing scanner overlay (visible: %v)", VisibleLabels(nodes, 15))
			}

			if IsPermissionDialogVisible(nodes) {
				res.permissionDialogObserved = true
				closeTapsSinceBack = 0
				if denyBtn, ok := FindPermissionDenyButton(nodes); ok {
					dx, dy := denyBtn.Bounds.Center()
					_ = r.ADB.Tap(ctx, dx, dy)
				} else {
					_ = r.ADB.KeyEvent(ctx, "KEYCODE_BACK")
				}
				if !time.Now().Before(deadline) {
					break
				}
				r.sleep(ctx, r.PollInterval)
				continue
			}

			// If another package (such as Android Home / Launcher) is foregrounded,
			// never send KEYCODE_BACK; bring our Activity back to the foreground.
			if !HasPackage(nodes, r.Cfg.PackageID) {
				if relaunchAttempts < 3 {
					relaunchAttempts++
					_, _ = r.ADB.StartMain(ctx, r.Cfg.Component(), r.Cfg.AutomationSocket)
				}
				if !time.Now().Before(deadline) {
					break
				}
				r.sleep(ctx, r.SettleDelay)
				continue
			}

			// Ignore transient empty accessibility trees dumped while the overlay or
			// window is mid-transition (e.g. Null child dumps); sending KEYCODE_BACK
			// blindly here can finish the root Activity to Home.
			if !HasVisibleContent(nodes) {
				if !time.Now().Before(deadline) {
					break
				}
				r.sleep(ctx, r.PollInterval)
				continue
			}

			if _, onHub := FindNode(nodes, scanQuery); onHub {
				if !res.overlayObserved && checkDelayedAppear && !confirmedHubOnce {
					// Give Android's permission-denial callback one settle beat to mount
					// the in-app recovery modal before concluding none appeared.
					confirmedHubOnce = true
					r.sleep(ctx, r.SettleDelay)
					continue
				}
				res.reachedHub = true
				break
			}

			res.overlayObserved = true
			if !captured && capturePrefix != "" {
				captured = true
				if artsModal, _, modalErr := r.captureAndVerify(ctx, capturePrefix, rawXML); modalErr == nil {
					res.artifacts = append(res.artifacts, artsModal...)
				}
				// Re-dump fresh bounds after screencap so layout transitions during
				// capture never cause a tap at stale Close button coordinates.
				if freshNodes, _, freshErr := r.dumpNodes(ctx); freshErr == nil {
					if IsANRDialogVisible(freshNodes) {
						return res, fmt.Errorf("Android ANR dialog visible while dismissing scanner overlay (visible: %v)", VisibleLabels(freshNodes, 15))
					}
					if IsPermissionDialogVisible(freshNodes) || !HasPackage(freshNodes, r.Cfg.PackageID) || !HasVisibleContent(freshNodes) {
						if !time.Now().Before(deadline) {
							break
						}
						r.sleep(ctx, r.PollInterval)
						continue
					}
					if _, nowOnHub := FindNode(freshNodes, scanQuery); nowOnHub {
						res.reachedHub = true
						break
					}
					nodes = freshNodes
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
			// Never send KEYCODE_BACK blindly in the same iteration after tapping Close:
			// if the Close tap succeeded, a trailing KEYCODE_BACK hits the root Connect
			// Hub Activity and exits the app to Home. Only fall back to KEYCODE_BACK on a
			// subsequent fresh dump confirming the in-app overlay is still visible after
			// prior Close taps failed to dismiss it.
			if ok {
				if closeTapsSinceBack >= 2 && backKeyAttempts < 2 {
					closeTapsSinceBack = 0
					backKeyAttempts++
					_ = r.ADB.KeyEvent(ctx, "KEYCODE_BACK")
				} else {
					closeTapsSinceBack++
					bx, by := closeBtn.Bounds.Center()
					_ = r.ADB.Tap(ctx, bx, by)
				}
			} else if backKeyAttempts < 2 {
				backKeyAttempts++
				_ = r.ADB.KeyEvent(ctx, "KEYCODE_BACK")
			}
		}

		if !time.Now().Before(deadline) {
			break
		}
		r.sleep(ctx, r.SettleDelay)
	}
	return res, nil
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
		if err := os.WriteFile(xmlPath, []byte(rawXML), 0o600); err == nil {
			paths = append(paths, xmlPath)
		}
	}
	const maxVisualAttempts = 5
	pngPath := filepath.Join(r.Cfg.ArtifactsDir, name+".png")
	var (
		lastPNG   []byte
		lastStats ScreenshotStats
		lastErr   error
	)
	for attempt := 0; attempt < maxVisualAttempts; attempt++ {
		if attempt > 0 {
			if ctx.Err() != nil {
				break
			}
			r.sleep(ctx, r.SettleDelay)
		}
		pngBytes, err := r.ADB.ScreencapPNG(ctx)
		if err != nil {
			lastErr = fmt.Errorf("capture screenshot %s: %w", name, err)
			continue
		}
		lastPNG = pngBytes
		stats, inspectErr := InspectScreenshotPNG(pngBytes)
		lastStats = stats
		if inspectErr == nil {
			if err := os.WriteFile(pngPath, pngBytes, 0o600); err != nil {
				return paths, stats, fmt.Errorf("write screenshot %s: %w", pngPath, err)
			}
			paths = append(paths, pngPath)
			return paths, stats, nil
		}
		// SurfaceFlinger can briefly return a transient blank/all-black frame while a
		// translucent SurfaceView or CameraX TextureView attaches and swaps EGL
		// buffers; retry before concluding the screen is genuinely stuck blank.
		lastErr = fmt.Errorf("screenshot %s failed visual sanity check: %w", name, inspectErr)
	}
	if len(lastPNG) > 0 {
		if err := os.WriteFile(pngPath, lastPNG, 0o600); err == nil {
			paths = append(paths, pngPath)
		}
	}
	return paths, lastStats, lastErr
}
