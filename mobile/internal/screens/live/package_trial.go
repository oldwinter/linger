package live

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/assets/avatars"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

// packageTrialState holds strictly in-memory state for a stateless 3-turn
// .linger-agent.zip blind-box sandbox trial. It is never written to SQLite,
// preferences, or disk caches, and is wiped on sheet close or host change.
type packageTrialState struct {
	open           bool
	openReq        bool
	sheetOpen      bool // UI-thread-only mirror passed to mobile.Sheet
	gen            uint64
	reqCancel      context.CancelFunc
	filename       string
	archiveSize    int
	archiveB64     string
	manifest       *api.AgentPackageManifestSummary
	messages       []api.AgentPackagePreviewMessage
	draft          string
	turnIndex      int
	remainingTurns int
	maxTurns       int
	guarantees     []string
	busy           bool
	errMsg         string
	blocked        *api.AgentPackageBlockedResponse
	scroll         ui.ScrollState
	openFileHook   func(mygo.OpenDialogOptions) ([]string, error)
}

func (s *packageTrialState) resetLocked() {
	s.gen++
	if s.reqCancel != nil {
		s.reqCancel()
		s.reqCancel = nil
	}
	s.archiveB64 = ""
	s.filename = ""
	s.archiveSize = 0
	s.manifest = nil
	s.messages = nil
	s.draft = ""
	s.turnIndex = 0
	s.remainingTurns = api.MaxAgentPackagePreviewTurns
	s.maxTurns = api.MaxAgentPackagePreviewTurns
	s.guarantees = []string{"zero_persistence", "zero_tools", "zero_personal_data"}
	s.busy = false
	s.errMsg = ""
	s.blocked = nil
}

// SetPackageTrialOpenFileHook overrides the native file picker for automated tests.
func (ctl *Controller) SetPackageTrialOpenFileHook(fn func(mygo.OpenDialogOptions) ([]string, error)) {
	ctl.mu.Lock()
	ctl.pkgTrial.openFileHook = fn
	ctl.mu.Unlock()
}

// OpenPackageTrial presents the stateless .linger-agent.zip 3-turn blind-box trial sheet.
func (ctl *Controller) OpenPackageTrial() {
	ctl.mu.Lock()
	ctl.pkgTrial.resetLocked()
	ctl.pkgTrial.openReq = true
	ctl.pkgTrial.open = true
	ctl.mu.Unlock()
	ctl.store.Notify()
}

// ClosePackageTrial closes the trial sheet and immediately zeroes all archive bytes & messages.
func (ctl *Controller) ClosePackageTrial() {
	ctl.mu.Lock()
	ctl.pkgTrial.resetLocked()
	ctl.pkgTrial.openReq = false
	ctl.pkgTrial.open = false
	ctl.mu.Unlock()
	ctl.store.Notify()
}

// LoadPackageTrialBytes validates and loads raw .linger-agent.zip bytes strictly in RAM.
func (ctl *Controller) LoadPackageTrialBytes(filename string, raw []byte) error {
	manifest, err := api.InspectAgentPackageZip(raw)
	if err != nil {
		ctl.mu.Lock()
		ctl.pkgTrial.errMsg = presentPackageInspectError(err)
		ctl.pkgTrial.blocked = nil
		ctl.mu.Unlock()
		ctl.store.Notify()
		return err
	}
	copied := append([]byte(nil), raw...)
	archiveSize := len(copied)
	encoded := base64.StdEncoding.EncodeToString(copied)
	api.ZeroBytes(copied)
	cleanName := strings.TrimSpace(filepath.Base(filename))
	if cleanName == "" || cleanName == "." || cleanName == string(filepath.Separator) {
		cleanName = "agent.linger-agent.zip"
	}

	ctl.mu.Lock()
	ctl.pkgTrial.resetLocked()
	ctl.pkgTrial.filename = cleanName
	ctl.pkgTrial.archiveSize = archiveSize
	ctl.pkgTrial.archiveB64 = encoded
	mCopy := manifest
	ctl.pkgTrial.manifest = &mCopy
	ctl.pkgTrial.open = true
	ctl.mu.Unlock()
	ctl.store.Notify()
	return nil
}

// PackageTrialHasArchive reports whether ephemeral archive bytes are currently held in RAM (for tests).
func (ctl *Controller) PackageTrialHasArchive() bool {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	return ctl.pkgTrial.archiveB64 != "" || len(ctl.pkgTrial.messages) > 0
}

func presentPackageInspectError(err error) string {
	switch {
	case errors.Is(err, api.ErrAgentPackageEmpty):
		return i18n.T("trial.err_empty")
	case errors.Is(err, api.ErrAgentPackageTooLarge):
		return i18n.T("trial.err_too_large")
	case errors.Is(err, api.ErrAgentPackageNotZip):
		return i18n.T("trial.err_not_zip")
	case errors.Is(err, api.ErrAgentPackageUnsafeArchive):
		return i18n.T("trial.err_unsafe_archive")
	case errors.Is(err, api.ErrAgentPackageInvalidManifest):
		return i18n.T("trial.err_invalid_manifest")
	default:
		return api.PresentError(err)
	}
}

func (ctl *Controller) pickPackageTrialFileAsync() {
	ctl.mu.Lock()
	hook := ctl.pkgTrial.openFileHook
	gen := ctl.pkgTrial.gen
	ctl.mu.Unlock()

	ctl.launchBg(func(_ context.Context) {
		opts := mygo.OpenDialogOptions{
			Title: i18n.T("trial.pick_dialog_title"),
		}
		var (
			paths []string
			err   error
		)
		if hook != nil {
			paths, err = hook(opts)
		} else {
			paths, err = mygo.Dialog.Open(opts)
		}
		if err != nil {
			ctl.mu.Lock()
			if ctl.pkgTrial.gen == gen {
				ctl.pkgTrial.errMsg = api.PresentError(err)
			}
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		if len(paths) == 0 || strings.TrimSpace(paths[0]) == "" {
			return
		}
		selected := strings.TrimSpace(paths[0])
		f, openErr := os.Open(selected)
		if openErr != nil {
			ctl.mu.Lock()
			if ctl.pkgTrial.gen == gen {
				ctl.pkgTrial.errMsg = i18n.T("trial.err_read_failed")
			}
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		info, statErr := f.Stat()
		if statErr != nil || !info.Mode().IsRegular() {
			_ = f.Close()
			ctl.mu.Lock()
			if ctl.pkgTrial.gen == gen {
				ctl.pkgTrial.errMsg = i18n.T("trial.err_read_failed")
			}
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		if info.Size() > api.MaxAgentPackageArchiveBytes {
			_ = f.Close()
			ctl.mu.Lock()
			if ctl.pkgTrial.gen == gen {
				ctl.pkgTrial.errMsg = i18n.T("trial.err_too_large")
			}
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		// Bounded read guards against TOCTOU file growth past 16 MiB.
		data, readErr := io.ReadAll(io.LimitReader(f, api.MaxAgentPackageArchiveBytes+1))
		_ = f.Close()
		if readErr != nil {
			api.ZeroBytes(data)
			ctl.mu.Lock()
			if ctl.pkgTrial.gen == gen {
				ctl.pkgTrial.errMsg = i18n.T("trial.err_read_failed")
			}
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		defer api.ZeroBytes(data)
		if len(data) == 0 {
			ctl.mu.Lock()
			if ctl.pkgTrial.gen == gen {
				ctl.pkgTrial.errMsg = i18n.T("trial.err_empty")
			}
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		if len(data) > api.MaxAgentPackageArchiveBytes {
			ctl.mu.Lock()
			if ctl.pkgTrial.gen == gen {
				ctl.pkgTrial.errMsg = i18n.T("trial.err_too_large")
			}
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}

		ctl.mu.Lock()
		stale := ctl.pkgTrial.gen != gen || !ctl.pkgTrial.open
		ctl.mu.Unlock()
		if stale {
			return
		}
		_ = ctl.LoadPackageTrialBytes(filepath.Base(selected), data)
	})
}

func (ctl *Controller) sendPackageTrialTurn(tenantID, prompt string) {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" {
		return
	}
	if utf8.RuneCountInString(prompt) > api.MaxAgentPackagePreviewMessageRunes {
		ctl.mu.Lock()
		ctl.pkgTrial.errMsg = i18n.Tf("trial.err_msg_too_long", map[string]any{"max": api.MaxAgentPackagePreviewMessageRunes})
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}

	cl := ctl.store.Client()
	if cl == nil || strings.TrimSpace(tenantID) == "" {
		ctl.mu.Lock()
		ctl.pkgTrial.errMsg = i18n.T("trial.err_disconnected")
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}

	ctl.mu.Lock()
	if ctl.pkgTrial.busy || ctl.pkgTrial.archiveB64 == "" || ctl.pkgTrial.blocked != nil {
		ctl.mu.Unlock()
		return
	}
	if ctl.pkgTrial.remainingTurns <= 0 || ctl.pkgTrial.turnIndex >= api.MaxAgentPackagePreviewTurns {
		ctl.pkgTrial.errMsg = i18n.T("err.trial_turn_limit")
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}
	nextMsgs := make([]api.AgentPackagePreviewMessage, 0, len(ctl.pkgTrial.messages)+1)
	nextMsgs = append(nextMsgs, ctl.pkgTrial.messages...)
	nextMsgs = append(nextMsgs, api.AgentPackagePreviewMessage{
		Role:    "user",
		Content: prompt,
	})
	if err := api.ValidateAgentPackagePreviewMessages(nextMsgs); err != nil {
		ctl.pkgTrial.errMsg = i18n.T("err.trial_turn_limit")
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}
	b64 := ctl.pkgTrial.archiveB64
	gen := ctl.pkgTrial.gen
	ctx, cancel := context.WithTimeout(context.Background(), api.DefaultAgentPackagePreviewTimeout)
	if ctl.pkgTrial.reqCancel != nil {
		ctl.pkgTrial.reqCancel()
	}
	ctl.pkgTrial.reqCancel = cancel
	ctl.pkgTrial.messages = nextMsgs
	ctl.pkgTrial.draft = ""
	ctl.pkgTrial.busy = true
	ctl.pkgTrial.errMsg = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		defer cancel()
		resp, err := cl.PreviewChatAgentPackage(ctx, tenantID, api.AgentPackagePreviewChatRequest{
			ArchiveBase64: b64,
			Messages:      nextMsgs,
		})

		ctl.mu.Lock()
		if ctl.pkgTrial.gen != gen || !ctl.pkgTrial.open || ctl.store.Client() != cl {
			ctl.mu.Unlock()
			return
		}
		ctl.pkgTrial.reqCancel = nil
		ctl.pkgTrial.busy = false
		if err != nil {
			// Roll back optimistic user message so alternating turns stay valid on retry.
			if len(ctl.pkgTrial.messages) == len(nextMsgs) {
				ctl.pkgTrial.messages = append([]api.AgentPackagePreviewMessage(nil), nextMsgs[:len(nextMsgs)-1]...)
				ctl.pkgTrial.draft = prompt
			}
			var blockedErr *api.AgentPackageBlockedError
			var rateErr *api.AgentPackageRateLimitError
			var apiErr *api.APIError
			switch {
			case errors.As(err, &blockedErr):
				cp := blockedErr.Response
				ctl.pkgTrial.blocked = &cp
				ctl.pkgTrial.errMsg = ""
				ctl.pkgTrial.draft = ""
			case errors.As(err, &rateErr) && rateErr.RetryAfterSeconds > 0:
				ctl.pkgTrial.errMsg = i18n.Tf("trial.err_rate_retry", map[string]any{"seconds": rateErr.RetryAfterSeconds})
			case errors.As(err, &apiErr) && apiErr.IsCode("TRIAL_TURN_LIMIT_REACHED"):
				ctl.pkgTrial.remainingTurns = 0
				ctl.pkgTrial.turnIndex = api.MaxAgentPackagePreviewTurns
				ctl.pkgTrial.errMsg = i18n.T("err.trial_turn_limit")
				ctl.pkgTrial.draft = ""
			default:
				ctl.pkgTrial.errMsg = api.PresentError(err)
			}
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		mCopy := resp.ManifestSummary
		ctl.pkgTrial.manifest = &mCopy
		ctl.pkgTrial.messages = append(ctl.pkgTrial.messages, api.AgentPackagePreviewMessage{
			Role:    "assistant",
			Content: resp.Reply,
		})
		ctl.pkgTrial.turnIndex = resp.TurnIndex
		ctl.pkgTrial.remainingTurns = resp.RemainingTurns
		if resp.MaxTurns > 0 {
			ctl.pkgTrial.maxTurns = resp.MaxTurns
		}
		if len(resp.SandboxGuarantees) > 0 {
			ctl.pkgTrial.guarantees = append([]string(nil), resp.SandboxGuarantees...)
		}
		ctl.mu.Unlock()
		ctl.store.Notify()
	}()
}

func (ctl *Controller) resetPackageTrialTranscript() {
	ctl.mu.Lock()
	if ctl.pkgTrial.manifest == nil {
		ctl.mu.Unlock()
		return
	}
	ctl.pkgTrial.gen++
	if ctl.pkgTrial.reqCancel != nil {
		ctl.pkgTrial.reqCancel()
		ctl.pkgTrial.reqCancel = nil
	}
	ctl.pkgTrial.messages = nil
	ctl.pkgTrial.draft = ""
	ctl.pkgTrial.turnIndex = 0
	ctl.pkgTrial.remainingTurns = api.MaxAgentPackagePreviewTurns
	ctl.pkgTrial.maxTurns = api.MaxAgentPackagePreviewTurns
	ctl.pkgTrial.busy = false
	ctl.pkgTrial.errMsg = ""
	ctl.mu.Unlock()
	ctl.store.Notify()
}

func (ctl *Controller) viewPackageTrialSheet(c *ui.Context, snap state.Snapshot) {
	ctl.mu.Lock()
	if ctl.pkgTrial.openReq {
		ctl.pkgTrial.open = true
		ctl.pkgTrial.openReq = false
	}
	wantOpen := ctl.pkgTrial.open
	ctl.mu.Unlock()

	ctl.pkgTrial.sheetOpen = wantOpen
	mobile.Sheet(c, &ctl.pkgTrial.sheetOpen, mobile.SheetOptions{
		Detents: []float32{0.85, 0.96},
		Label:   i18n.T("trial.sheet_title"),
	}, func() {
		ctl.ViewPackageTrialContent(c, snap, true)
	})
	if wantOpen && !ctl.pkgTrial.sheetOpen {
		ctl.mu.Lock()
		ctl.pkgTrial.open = false
		ctl.pkgTrial.resetLocked()
		ctl.mu.Unlock()
	}
}

// ViewPackageTrialContent renders the standalone blind-box 3-turn trial body
// (reused by both the modal bottom sheet and golden/visual snapshot tests).
func (ctl *Controller) ViewPackageTrialContent(c *ui.Context, snap state.Snapshot, showClose bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	ctl.mu.Lock()
	filename := ctl.pkgTrial.filename
	archiveSize := ctl.pkgTrial.archiveSize
	var manifest *api.AgentPackageManifestSummary
	if ctl.pkgTrial.manifest != nil {
		cp := *ctl.pkgTrial.manifest
		manifest = &cp
	}
	msgs := append([]api.AgentPackagePreviewMessage(nil), ctl.pkgTrial.messages...)
	turnIdx := ctl.pkgTrial.turnIndex
	remaining := ctl.pkgTrial.remainingTurns
	maxTurns := ctl.pkgTrial.maxTurns
	if maxTurns <= 0 {
		maxTurns = api.MaxAgentPackagePreviewTurns
	}
	guarantees := append([]string(nil), ctl.pkgTrial.guarantees...)
	busy := ctl.pkgTrial.busy
	errMsg := ctl.pkgTrial.errMsg
	var blocked *api.AgentPackageBlockedResponse
	if ctl.pkgTrial.blocked != nil {
		bcp := *ctl.pkgTrial.blocked
		bcp.Findings = append([]api.AgentPackageSecretFinding(nil), ctl.pkgTrial.blocked.Findings...)
		bcp.Stripped = append([]api.AgentPackageStrippedItem(nil), ctl.pkgTrial.blocked.Stripped...)
		blocked = &bcp
	}
	ctl.mu.Unlock()

	if len(guarantees) == 0 {
		guarantees = []string{"zero_persistence", "zero_tools", "zero_personal_data"}
	}

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		// Sheet header + sandbox guarantee strip
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(10, 16, 10, 16).Gap(8).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, i18n.T("trial.sheet_title")).FontSize(18).Bold().LetterSpacing(-0.2).TextColor(t.Text).MaxLines(1)
						ui.Text(c, i18n.T("trial.sheet_subtitle")).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
					})
					if showClose {
						closeBtn := ui.Row(c).Size(theme.TouchTarget, theme.TouchTarget).Radius(12).
							Background(ex.MutedBg).Border(1, ex.SubtleBorder).
							AlignItems(ui.Center).Justify(ui.Center).
							Role(ui.RoleButton).Label(i18n.T("common.close"))
						if closeBtn.Pressed() {
							closeBtn.Background(t.SurfacePressed)
						}
						closeBtn.Children(func() {
							theme.IconBox(c, 16, t.Text, theme.IconClose)
						})
						if closeBtn.Clicked() {
							ctl.ClosePackageTrial()
						}
					}
				})

				// Always-visible 3 sandbox guarantee pills
				ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
					for _, g := range guarantees {
						components.StatusDotPill(c, sandboxGuaranteeLabel(g), components.ToneSuccess)
					}
				})
			})
		})

		components.InsetDivider(c, 0)

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).TrackScroll(&ctl.pkgTrial.scroll).Children(func() {
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(14, 16, 20, 16).Gap(12).Children(func() {
					if errMsg != "" {
						components.StatusBanner(c, components.ToneDanger, errMsg, i18n.T("common.dismiss"), func() {
							ctl.mu.Lock()
							ctl.pkgTrial.errMsg = ""
							ctl.mu.Unlock()
						})
					}

					if blocked != nil {
						ctl.viewPackageBlockedCard(c, *blocked)
					}

					if manifest == nil {
						ctl.viewPackagePickerCard(c, snap.ActiveHost == nil)
						return
					}

					// Blind-box manifest reveal card with real embedded animal avatar
					ctl.viewPackageManifestCard(c, *manifest, filename, archiveSize, turnIdx, remaining, maxTurns, busy)

					// v1.1 starter demo_prompts before Turn 1
					if len(msgs) == 0 && len(manifest.DemoPrompts) > 0 && blocked == nil && remaining > 0 {
						ui.Column(c).FillWidth().Gap(6).Children(func() {
							ui.Text(c, i18n.T("trial.demo_prompts_label")).FontSize(11.5).FontWeight(600).TextColor(t.TextMuted)
							for pi, dp := range manifest.DemoPrompts {
								dp := dp
								chip := ui.Row(c.Key(fmt.Sprintf("dp_%d", pi))).FillWidth().MinHeight(theme.TouchTarget).
									Padding(9, 13).Radius(13).Background(t.Surface).Border(1, ex.SubtleBorder).
									AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).
									Role(ui.RoleButton).Label(dp).Disabled(busy || snap.ActiveHost == nil)
								if chip.Pressed() {
									chip.Background(t.SurfacePressed)
								}
								chip.Children(func() {
									ui.Text(c, dp).FontSize(13).TextColor(t.Text).Grow(1).Basis(0).MaxLines(2)
									theme.IconBox(c, 14, ex.BrandText, theme.IconSend)
								})
								if chip.Clicked() {
									ctl.sendPackageTrialTurn(snap.TenantID, dp)
								}
							}
						})
					}

					// Ephemeral sandbox transcript bubbles
					if len(msgs) > 0 {
						ui.Column(c).FillWidth().Gap(10).Children(func() {
							for mi, msg := range msgs {
								isUser := msg.Role == "user"
								if isUser {
									ui.Row(c.Key(fmt.Sprintf("tm_%d", mi))).FillWidth().Justify(ui.End).Padding(0, 0, 0, 36).Children(func() {
										ui.Column(c).Background(ex.OwnBubbleBg).Radius(18, 18, 6, 18).
											Padding(10, 14).Children(func() {
											ui.Text(c, msg.Content).FontSize(13.5).TextColor(ex.OwnBubbleText)
										})
									})
								} else {
									ui.Row(c.Key(fmt.Sprintf("tm_%d", mi))).FillWidth().Justify(ui.Start).Padding(0, 28, 0, 0).Gap(8).AlignItems(ui.Start).Children(func() {
										drawClosedWhitelistAvatar(c, manifest.AvatarKey, manifest.Name, 28)
										bubble := ui.Column(c).Grow(1).Basis(0).Background(t.Surface).Radius(6, 18, 18, 18).
											Padding(10, 13).Border(1, ex.SubtleBorder)
										bubble.Children(func() {
											ui.Text(c, msg.Content).FontSize(13.5).TextColor(t.Text)
										})
									})
								}
							}
						})
					}

					if busy {
						ui.Row(c).FillWidth().Padding(8, 12).Radius(12).Background(ex.MutedBg).AlignItems(ui.Center).Gap(8).Children(func() {
							theme.IconBox(c, 14, ex.BrandText, theme.IconSparkle)
							ui.Text(c, i18n.T("trial.thinking")).FontSize(12.5).TextColor(t.TextMuted)
						})
					}
				})
			})
		})

		footerPadBottom := max(float32(14), m.SafeBottom+10)

		// Pinned completion footer once all 3 stateless turns are consumed.
		if manifest != nil && blocked == nil && remaining <= 0 {
			components.InsetDivider(c, 0)
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(12, 16, footerPadBottom, 16).Background(t.Surface).Children(func() {
					doneCard := ui.Column(c).FillWidth().Background(ex.BrandTint).Radius(16).
						Padding(12, 14).Gap(8).Border(1, ex.Brand.Alpha(0.22))
					doneCard.Children(func() {
						ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(7).Children(func() {
							theme.IconBox(c, 16, ex.BrandText, theme.IconCheck)
							ui.Text(c, i18n.T("trial.complete_title")).FontSize(14).FontWeight(600).TextColor(t.Text)
						})
						ui.Text(c, i18n.T("trial.complete_body")).FontSize(12).TextColor(t.TextMuted)
						ui.Row(c).FillWidth().Wrap().Gap(8).Children(func() {
							resetBtn := components.CompactSecondaryButton(c, i18n.T("trial.reset_btn"), theme.IconRefresh, busy)
							if resetBtn.Clicked() {
								ctl.resetPackageTrialTranscript()
							}
							swapBtn := components.CompactPrimaryButton(c, i18n.T("trial.try_another_btn"), theme.IconFolder, busy)
							if swapBtn.Clicked() {
								ctl.pickPackageTrialFileAsync()
							}
						})
					})
				})
			})
		}

		// Bottom composer (only when archive loaded, unblocked, and turns remain)
		if manifest != nil && blocked == nil && remaining > 0 {
			components.InsetDivider(c, 0)
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(10, 14, footerPadBottom, 14).Gap(6).Background(t.Surface).Children(func() {
					ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
						inp := ui.TextInput(c, &ctl.pkgTrial.draft).
							Grow(1).Basis(0).MinHeight(theme.TouchTarget).Radius(12).
							Placeholder(i18n.T("trial.input_placeholder")).
							Label(i18n.T("trial.input_placeholder"))
						canSend := !busy && snap.ActiveHost != nil && strings.TrimSpace(ctl.pkgTrial.draft) != ""
						if inp.Submitted() && canSend {
							ctl.sendPackageTrialTurn(snap.TenantID, ctl.pkgTrial.draft)
						}
						sendBtn := components.CompactPrimaryButton(c, i18n.T("trial.send_btn"), theme.IconSend, !canSend)
						if sendBtn.Clicked() {
							ctl.sendPackageTrialTurn(snap.TenantID, ctl.pkgTrial.draft)
						}
					})
					ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Text(c, i18n.Tf("trial.turns_remaining", map[string]any{
							"remaining": remaining,
							"max":       maxTurns,
						})).FontSize(11).TextColor(t.TextMuted).Shrink(0).MaxLines(1)
						ui.Text(c, i18n.T("trial.desktop_only_hint")).FontSize(11).TextColor(ex.TextSubtle).MaxLines(1)
					})
				})
			})
		}
	})
}

func (ctl *Controller) viewPackagePickerCard(c *ui.Context, disconnected bool) {
	t := c.Theme()
	ex := theme.Extra(t)

	card := ui.Column(c).FillWidth().Background(t.Surface).Radius(20).
		Padding(24, 18).Gap(12).AlignItems(ui.Center).Border(1, ex.SubtleBorder)
	components.ApplyCardElevation(card, t)
	card.Children(func() {
		badge := ui.Row(c).Size(54, 54).Radius(27).Background(ex.BrandTint).
			AlignItems(ui.Center).Justify(ui.Center)
		badge.Children(func() {
			theme.IconBox(c, 24, ex.BrandText, theme.IconShield)
		})
		ui.Text(c, i18n.T("trial.picker_title")).FontSize(16).Bold().TextColor(t.Text)
		ui.Text(c, i18n.T("trial.picker_body")).FontSize(13).TextColor(t.TextMuted)
		pickBtn := components.PrimaryTouchButton(c, i18n.T("trial.pick_btn"), false)
		pickBtn.FillWidth()
		if pickBtn.Clicked() {
			ctl.pickPackageTrialFileAsync()
		}
		if disconnected {
			ui.Text(c, i18n.T("trial.err_disconnected")).FontSize(11.5).TextColor(t.Warning)
		}
		ui.Text(c, i18n.T("trial.desktop_only_banner")).FontSize(11.5).TextColor(ex.TextSubtle)
	})
}

func (ctl *Controller) viewPackageManifestCard(c *ui.Context, manifest api.AgentPackageManifestSummary, filename string, archiveSize, turnIdx, remaining, maxTurns int, busy bool) {
	t := c.Theme()
	ex := theme.Extra(t)

	card := ui.Column(c).FillWidth().Background(t.Surface).Radius(18).Padding(14, 15).Gap(10)
	components.ApplyCardElevation(card, t)
	card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(12).Children(func() {
			drawClosedWhitelistAvatar(c, manifest.AvatarKey, manifest.Name, 48)
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
					ui.Text(c, manifest.Name).FontSize(16).Bold().TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
					components.StatusPill(c, "v"+manifest.SchemaVersion, components.ToneBrand)
				})
				if manifest.Tagline != "" {
					ui.Text(c, manifest.Tagline).FontSize(12.5).FontWeight(500).TextColor(ex.BrandText).MaxLines(2)
				} else if manifest.Description != "" {
					ui.Text(c, manifest.Description).FontSize(12.5).TextColor(t.TextMuted).MaxLines(2)
				}
			})
		})

		if manifest.Tagline != "" && manifest.Description != "" {
			ui.Text(c, manifest.Description).FontSize(12.5).TextColor(t.TextMuted).MaxLines(2)
		}

		// Compact metadata chips
		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			if len(manifest.Skills) > 0 {
				components.StatusPill(c, i18n.Tf("live.agents.skills_count", map[string]any{"count": len(manifest.Skills)}), components.ToneNeutral)
			}
			if manifest.HasMemory {
				components.StatusPill(c, i18n.T("trial.meta_memory"), components.ToneNeutral)
			}
			if manifest.SchedulesCount > 0 {
				components.StatusPill(c, i18n.Tf("trial.meta_schedules", map[string]any{"count": manifest.SchedulesCount}), components.ToneNeutral)
			}
			if manifest.MCPServersCount > 0 {
				components.StatusPill(c, i18n.Tf("trial.meta_mcp", map[string]any{"count": manifest.MCPServersCount}), components.ToneNeutral)
			}
			if filename != "" {
				sizeKB := max(1, (archiveSize+1023)/1024)
				components.StatusPill(c, fmt.Sprintf("%s · %d KB", filename, sizeKB), components.ToneNeutral)
			}
		})

		components.InsetDivider(c, 0)

		// 3-dot turn counter + clear/swap controls
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Row(c).AlignItems(ui.Center).Gap(6).Children(func() {
				for i := range maxTurns {
					dotCol := ex.SubtleBorder
					if i < turnIdx {
						dotCol = ex.Brand
					}
					ui.Box(c.Key(fmt.Sprintf("tdot_%d", i))).Size(8, 8).Radius(4).Background(dotCol)
				}
				ui.Text(c, i18n.Tf("trial.turn_counter", map[string]any{
					"used":      turnIdx,
					"max":       maxTurns,
					"remaining": remaining,
				})).FontSize(12).FontWeight(600).TextColor(t.Text)
			})
			clearBtn := components.CompactSecondaryButton(c, i18n.T("trial.clear_btn"), nil, busy)
			if clearBtn.Clicked() {
				ctl.mu.Lock()
				ctl.pkgTrial.resetLocked()
				ctl.mu.Unlock()
				ctl.store.Notify()
			}
		})
	})
}

func (ctl *Controller) viewPackageBlockedCard(c *ui.Context, blocked api.AgentPackageBlockedResponse) {
	t := c.Theme()
	ex := theme.Extra(t)

	card := ui.Column(c).FillWidth().Background(ex.DangerTint).Radius(16).
		Padding(14, 15).Gap(8).Border(1, t.Danger.Alpha(0.28))
	card.Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(7).Children(func() {
			theme.IconBox(c, 16, t.Danger, theme.IconAlert)
			ui.Text(c, i18n.T("trial.blocked_title")).FontSize(14.5).Bold().TextColor(t.Danger)
		})
		ui.Text(c, i18n.T("trial.blocked_body")).FontSize(12.5).TextColor(t.Text)

		shown := min(len(blocked.Findings), 6)
		for i := range shown {
			f := blocked.Findings[i]
			loc := fmt.Sprintf("%s:%d:%d", f.File, f.Line, f.Column)
			row := ui.Column(c.Key(fmt.Sprintf("bf_%d", i))).FillWidth().Background(t.Surface).
				Radius(10).Padding(8, 10).Gap(2).Border(0.75, t.Danger.Alpha(0.22))
			row.Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
					ui.Text(c, f.Rule).FontSize(12).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
					components.StatusPill(c, strings.ToUpper(strings.TrimSpace(f.Severity)), components.ToneDanger)
				})
				ui.Text(c, loc+" · "+f.MaskedLocation).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
			})
		}
		if len(blocked.Findings) > shown {
			ui.Text(c, i18n.Tf("trial.blocked_more", map[string]any{"count": len(blocked.Findings) - shown})).
				FontSize(11.5).TextColor(t.TextMuted)
		}
		swapBtn := components.CompactSecondaryButton(c, i18n.T("trial.try_another_btn"), theme.IconFolder, false)
		if swapBtn.Clicked() {
			ctl.mu.Lock()
			ctl.pkgTrial.resetLocked()
			ctl.mu.Unlock()
			ctl.pickPackageTrialFileAsync()
		}
	})
}

func sandboxGuaranteeLabel(key string) string {
	switch strings.TrimSpace(key) {
	case "zero_persistence":
		return i18n.T("trial.badge_zero_persistence")
	case "zero_tools":
		return i18n.T("trial.badge_zero_tools")
	case "zero_personal_data":
		return i18n.T("trial.badge_zero_personal_data")
	default:
		return key
	}
}

// drawClosedWhitelistAvatar renders one of the 24 embedded circular .webp animal
// avatars resolved through avatars.ParseKey (closed whitelist, zero remote URLs).
func drawClosedWhitelistAvatar(c *ui.Context, avatarKey, seed string, size float32) {
	spec := avatars.ParseKey(avatarKey, seed)
	ui.Box(c).Size(size, size).Radius(size / 2).Shrink(0).Draw(func(p *ui.Painter, bounds ui.Rect) {
		p.Fill(bounds, spec.Color, size/2)
		if bmp, err := avatars.Bitmap(spec.Figure); err == nil && bmp != nil {
			pad := float32(1.5)
			p.Image(bmp, ui.Rect{
				X: bounds.X + pad,
				Y: bounds.Y + pad,
				W: bounds.W - pad*2,
				H: bounds.H - pad*2,
			}, ui.Cover)
		}
	})
}
