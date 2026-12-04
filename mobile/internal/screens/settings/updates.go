package settings

import (
	"context"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/theme"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

func (s *Screen) viewAppUpdatesCard(c *ui.Context, prefs config.AppPreferences) {
	t := c.Theme()

	var mgr *updater.Manager
	var snap updater.Snapshot
	if s.deps.Store != nil {
		mgr = s.deps.Store.Updater()
		snap = s.deps.Store.Snapshot().Update
	}
	if snap.CurrentVersion == "" {
		snap.CurrentVersion = updater.EffectiveBuildVersion()
		snap.AutoCheckEnabled = prefs.Updates.AutoCheckEnabled()
		snap.SkippedVersion = prefs.Updates.SkippedVersion
		snap.Status = updater.StatusIdle
	}

	versionSub := i18n.Tf("updater.version_meta", map[string]any{"version": snap.CurrentVersion})
	if snap.CanSelfInstall && strings.TrimSpace(snap.PrimaryABI) != "" {
		versionSub = i18n.Tf("updater.version_meta_abi", map[string]any{
			"version": snap.CurrentVersion,
			"abi":     snap.PrimaryABI,
		})
	}

	// Non-Android platforms (including iOS) must never check for or expose external
	// Android APK updates; render a clean version card only.
	if !snap.CanSelfInstall {
		components.SectionCard(c, i18n.T("updater.about_title"), versionSub, nil, func() {
			ui.Text(c, i18n.T("updater.non_android_version_note")).FontSize(12.5).LineHeight(1.38).TextColor(t.TextMuted)
		})
		return
	}

	statusLbl, statusTone := updateStatusPill(snap)

	components.SectionCard(c, i18n.T("updater.title"), versionSub, func() {
		if statusLbl != "" {
			components.StatusDotPill(c, statusLbl, statusTone)
		}
	}, func() {
		lastCheckedText := i18n.T("updater.last_checked_never")
		if !snap.LastCheckedAt.IsZero() {
			lastCheckedText = i18n.Tf("updater.last_checked", map[string]any{
				"time": i18n.FormatDateTime(snap.LastCheckedAt),
			})
		}
		ui.Text(c, lastCheckedText).FontSize(12).TextColor(t.TextMuted)

		autoOn := snap.AutoCheckEnabled
		ui.Row(c).FillWidth().MinHeight(44).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, i18n.T("updater.auto_check_label")).FontSize(14).FontWeight(600).TextColor(t.Text)
				ui.Text(c, i18n.T("updater.auto_check_sub")).FontSize(12).TextColor(t.TextMuted)
			})
			sw := mobile.Switch(c, &autoOn).Label(i18n.T("updater.auto_check_a11y"))
			if sw.Changed() {
				components.HapticLight()
				var saveErr error
				if mgr != nil {
					saveErr = mgr.SetAutoCheckEnabled(autoOn)
				} else if s.deps.Store != nil {
					u := prefs.Updates
					u.AutoCheckDisabled = !autoOn
					saveErr = s.deps.Store.SetUpdatePreferences(u)
				}
				if saveErr != nil {
					s.prefsError = api.PresentError(saveErr)
					s.errorToast(s.prefsError)
				}
			}
		})

		if snap.Status == updater.StatusError {
			components.StatusBanner(c, components.ToneDanger, localizedUpdateError(snap.ErrorCode, snap.ErrorMessage), "", nil)
		}

		if snap.Status == updater.StatusPermissionNeeded {
			components.StatusBanner(c, components.ToneWarning, i18n.T("updater.permission_body"), "", nil)
		}

		if snap.Release != nil {
			s.viewReleaseDetailBox(c, snap)
		}

		s.viewUpdateActions(c, mgr, snap)
	})
}

func (s *Screen) viewReleaseDetailBox(c *ui.Context, snap updater.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	rel := snap.Release
	if rel == nil {
		return
	}

	ui.Column(c).FillWidth().Padding(10, 12).Radius(8).Background(ex.MutedBg).
		Border(0.75, ex.SubtleBorder).Gap(6).Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Wrap().Gap(6).Children(func() {
			ui.Text(c, i18n.Tf("updater.release_heading", map[string]any{"version": rel.Version})).
				FontSize(13.5).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0)
			if rel.APKAsset != nil && rel.APKAsset.Size > 0 {
				components.StatusPill(c, formatByteSize(rel.APKAsset.Size), components.ToneNeutral)
			}
			if snap.Status == updater.StatusReadyToInstall && snap.VerifiedSHA256 != "" {
				components.StatusPill(c, i18n.T("updater.sha256_verified_pill"), components.ToneSuccess)
			} else if rel.ExpectedSHA256 != "" {
				components.StatusPill(c, i18n.T("updater.sha256_available_pill"), components.ToneInfo)
			}
		})

		if notes := updater.SummarizeReleaseNotes(rel.Body, 280); notes != "" {
			ui.Text(c, notes).FontSize(12).LineHeight(1.4).TextColor(t.TextMuted).MaxLines(4)
		}

		if snap.Status == updater.StatusDownloading {
			frac := 0.0
			if snap.Progress.Percent > 0 {
				frac = float64(snap.Progress.Percent) / 100.0
			}
			ui.Progress(c, frac).FillWidth().Height(6)
			var progText string
			if snap.Progress.TotalBytes > 0 && snap.Progress.Percent >= 0 {
				progText = i18n.Tf("updater.progress_known", map[string]any{
					"downloaded": formatByteSize(snap.Progress.DownloadedBytes),
					"total":      formatByteSize(snap.Progress.TotalBytes),
					"percent":    snap.Progress.Percent,
				})
			} else {
				progText = i18n.Tf("updater.progress_unknown", map[string]any{
					"downloaded": formatByteSize(snap.Progress.DownloadedBytes),
				})
			}
			ui.Text(c, progText).FontSize(12).TextColor(t.TextMuted)
		} else if snap.Status == updater.StatusVerifying {
			ui.Progress(c, 1.0).FillWidth().Height(6)
			ui.Text(c, i18n.T("updater.verifying_body")).FontSize(12).TextColor(t.TextMuted)
		}

		if snap.Status == updater.StatusAvailable {
			if !snap.CanSelfInstall {
				ui.Text(c, i18n.T("updater.non_android_hint")).FontSize(12).LineHeight(1.35).TextColor(t.TextMuted)
			} else if rel.APKAsset == nil {
				abi := snap.PrimaryABI
				if abi == "" {
					abi = "unknown"
				}
				ui.Text(c, i18n.Tf("updater.no_apk_hint", map[string]any{"abi": abi})).
					FontSize(12).LineHeight(1.35).TextColor(t.TextMuted)
			}
		}
	})
}

func (s *Screen) viewUpdateActions(c *ui.Context, mgr *updater.Manager, snap updater.Snapshot) {
	openReleasePage := func() {
		targetURL := updater.DefaultReleasePageURL
		if snap.Release != nil && strings.TrimSpace(snap.Release.HTMLURL) != "" {
			targetURL = strings.TrimSpace(snap.Release.HTMLURL)
		}
		if mgr != nil {
			if err := mgr.OpenReleasePage(); err == nil {
				return
			}
		}
		c.OpenURL(targetURL)
	}

	switch snap.Status {
	case updater.StatusDownloading:
		cancelBtn := components.SecondaryTouchButton(c, i18n.T("updater.btn.cancel_download"), mgr == nil)
		cancelBtn.FillWidth()
		if cancelBtn.Clicked() && mgr != nil {
			components.HapticLight()
			mgr.CancelDownload()
		}

	case updater.StatusVerifying:
		btn := components.PrimaryTouchButton(c, i18n.T("updater.status.verifying"), true)
		btn.FillWidth()

	case updater.StatusInstalling:
		btn := components.PrimaryTouchButton(c, i18n.T("updater.btn.opening_installer"), true)
		btn.FillWidth()

	case updater.StatusPermissionNeeded:
		permBtn := components.PrimaryTouchButton(c, i18n.T("updater.btn.allow_in_settings"), mgr == nil)
		permBtn.FillWidth()
		if permBtn.Clicked() && mgr != nil {
			components.HapticLight()
			go mgr.OpenInstallPermissionSettings(context.Background())
		}
		if snap.Release != nil {
			retryBtn := components.SecondaryTouchButton(c, i18n.Tf("updater.btn.install_now", map[string]any{"version": snap.Release.Version}), mgr == nil)
			retryBtn.FillWidth()
			if retryBtn.Clicked() && mgr != nil {
				components.HapticLight()
				go mgr.InstallDownloaded(context.Background())
			}
		}

	case updater.StatusReadyToInstall:
		ver := ""
		if snap.Release != nil {
			ver = snap.Release.Version
		}
		installBtn := components.PrimaryTouchButton(c, i18n.Tf("updater.btn.install_now", map[string]any{"version": ver}), mgr == nil)
		installBtn.FillWidth()
		if installBtn.Clicked() && mgr != nil {
			components.HapticLight()
			go mgr.InstallDownloaded(context.Background())
		}
		checkBtn := components.SecondaryTouchButton(c, i18n.T("updater.btn.check"), mgr == nil)
		checkBtn.FillWidth()
		if checkBtn.Clicked() && mgr != nil {
			components.HapticLight()
			go mgr.CheckNow(context.Background())
		}

	case updater.StatusAvailable:
		if snap.CanSelfInstall && snap.Release != nil && snap.Release.APKAsset != nil {
			dlBtn := components.PrimaryTouchButton(c, i18n.T("updater.btn.download_install"), mgr == nil)
			dlBtn.FillWidth()
			if dlBtn.Clicked() && mgr != nil {
				components.HapticLight()
				go mgr.DownloadAndInstall(context.Background())
			}
		} else {
			ghBtn := components.PrimaryTouchButton(c, i18n.T("updater.btn.open_github"), false)
			ghBtn.FillWidth()
			if ghBtn.Clicked() {
				components.HapticLight()
				openReleasePage()
			}
		}

		ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
			if !snap.IsReleaseSkipped() && snap.Release != nil {
				skipBtn := components.SecondaryTouchButton(c, i18n.T("updater.btn.skip_version"), mgr == nil)
				skipBtn.Grow(1).Basis(0)
				if skipBtn.Clicked() && mgr != nil {
					components.HapticLight()
					if err := mgr.SkipCurrentRelease(); err != nil {
						s.prefsError = api.PresentError(err)
						s.errorToast(s.prefsError)
					}
				}
			}
			checkBtn := components.SecondaryTouchButton(c, i18n.T("updater.btn.check"), mgr == nil)
			checkBtn.Grow(1).Basis(0)
			if checkBtn.Clicked() && mgr != nil {
				components.HapticLight()
				go mgr.CheckNow(context.Background())
			}
		})

	default:
		if snap.Status == updater.StatusError && snap.Release != nil && snap.CanSelfInstall && snap.Release.APKAsset != nil {
			retryBtn := components.PrimaryTouchButton(c, i18n.T("updater.btn.retry_download"), mgr == nil)
			retryBtn.FillWidth()
			if retryBtn.Clicked() && mgr != nil {
				components.HapticLight()
				go mgr.DownloadAndInstall(context.Background())
			}
		}
		checking := snap.Status == updater.StatusChecking
		checkLbl := i18n.T("updater.btn.check")
		if checking {
			checkLbl = i18n.T("updater.btn.checking")
		}
		checkBtn := components.SecondaryTouchButton(c, checkLbl, checking || mgr == nil)
		checkBtn.FillWidth()
		if checkBtn.Clicked() && mgr != nil {
			components.HapticLight()
			go mgr.CheckNow(context.Background())
		}
		if snap.Status == updater.StatusError && snap.Release != nil && snap.CanSelfInstall {
			ghBtn := components.SecondaryTouchButton(c, i18n.T("updater.btn.open_github"), false)
			ghBtn.FillWidth()
			if ghBtn.Clicked() {
				components.HapticLight()
				openReleasePage()
			}
		}
	}
}

func updateStatusPill(snap updater.Snapshot) (string, components.Tone) {
	switch snap.Status {
	case updater.StatusChecking:
		return i18n.T("updater.status.checking"), components.ToneInfo
	case updater.StatusUpToDate:
		return i18n.T("updater.status.up_to_date"), components.ToneSuccess
	case updater.StatusAvailable:
		if snap.IsReleaseSkipped() {
			return i18n.T("updater.status.skipped"), components.ToneNeutral
		}
		if snap.Release != nil {
			return i18n.Tf("updater.status.available", map[string]any{"version": snap.Release.Version}), components.ToneBrand
		}
		return "", components.ToneNeutral
	case updater.StatusDownloading:
		return i18n.T("updater.status.downloading"), components.ToneInfo
	case updater.StatusVerifying:
		return i18n.T("updater.status.verifying"), components.ToneInfo
	case updater.StatusPermissionNeeded:
		return i18n.T("updater.status.permission_needed"), components.ToneWarning
	case updater.StatusReadyToInstall:
		return i18n.T("updater.status.ready_to_install"), components.ToneSuccess
	case updater.StatusInstalling:
		return i18n.T("updater.status.installing"), components.ToneInfo
	case updater.StatusError:
		return i18n.T("updater.status.error"), components.ToneDanger
	default:
		return "", components.ToneNeutral
	}
}

func localizedUpdateError(code updater.ErrorCode, rawMsg string) string {
	switch code {
	case updater.ErrCodeSignatureConflict:
		return i18n.T("updater.err.signature_conflict")
	case updater.ErrCodeChecksumMismatch:
		return i18n.T("updater.err.checksum_mismatch")
	case updater.ErrCodeRateLimited:
		return i18n.T("updater.err.rate_limited")
	default:
		msg := strings.TrimSpace(rawMsg)
		if msg == "" {
			return i18n.T("updater.status.error")
		}
		return i18n.Tf("updater.err.generic", map[string]any{"err": msg})
	}
}

func formatByteSize(bytes int64) string {
	if bytes < 1024*1024 {
		return i18n.FormatKB(bytes)
	}
	return i18n.FormatMemorySize(bytes)
}
