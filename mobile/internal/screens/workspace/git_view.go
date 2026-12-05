package workspace

import (
	"context"
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func (s *Screen) loadGit(ctx context.Context, wsID, diffPath string, staged bool) {
	cl := s.activeClient()
	if cl == nil || cl.Mode() != api.AuthModeCompanion || wsID == "" {
		return
	}
	isDiffView := diffPath != ""
	s.mu.Lock()
	if isDiffView {
		s.diffGen++
		s.diffLoading = true
		s.diffErr = ""
	} else {
		s.gitLoading = true
		s.gitErr = ""
	}
	gen := s.diffGen
	s.mu.Unlock()
	s.notify()

	res, err := cl.GetCompanionWorkspaceGit(ctx, wsID, diffPath, staged)
	s.mu.Lock()
	if s.activeClient() != cl || s.selectedWSID != wsID {
		s.mu.Unlock()
		return
	}
	if isDiffView {
		if s.diffGen != gen {
			s.mu.Unlock()
			return
		}
		s.diffLoading = false
		if err != nil {
			s.diffErr = api.PresentError(err)
		} else {
			cp := res
			s.diffData = &cp
			s.diffErr = ""
		}
	} else {
		s.gitLoading = false
		if err != nil {
			s.gitErr = api.PresentError(err)
		} else {
			cp := res
			s.gitData = &cp
			s.gitErr = ""
		}
	}
	s.mu.Unlock()
	s.notify()
}

func (s *Screen) openDiff(wsID, targetPath string, staged bool) {
	s.mu.Lock()
	s.selectedDiff = true
	s.diffTarget = targetPath
	s.gitStaged = staged
	s.diffData = nil
	s.diffErr = ""
	s.diffLoading = true
	s.mu.Unlock()
	s.enqueueUI(func() {
		s.diffScroll.X = 0
		s.diffScroll.Y = 0
	})
	if s.deps.OnOpenDiff != nil {
		s.deps.OnOpenDiff(wsID, targetPath, staged)
	}
	if targetPath == "" {
		// Full aggregate diff uses the overview gitData if matching staged flag; still fetch fresh.
		go s.loadDiffForView(context.Background(), wsID, "", staged)
		return
	}
	go s.loadGit(context.Background(), wsID, targetPath, staged)
}

func (s *Screen) loadDiffForView(ctx context.Context, wsID, targetPath string, staged bool) {
	cl := s.activeClient()
	if cl == nil || cl.Mode() != api.AuthModeCompanion || wsID == "" {
		return
	}
	s.mu.Lock()
	s.diffGen++
	gen := s.diffGen
	s.diffLoading = true
	s.diffErr = ""
	s.mu.Unlock()
	s.notify()

	res, err := cl.GetCompanionWorkspaceGit(ctx, wsID, targetPath, staged)
	s.mu.Lock()
	if s.activeClient() != cl || s.selectedWSID != wsID || s.diffGen != gen {
		s.mu.Unlock()
		return
	}
	s.diffLoading = false
	if err != nil {
		s.diffErr = api.PresentError(err)
	} else {
		cp := res
		s.diffData = &cp
		s.diffErr = ""
	}
	s.mu.Unlock()
	s.notify()
}

func (s *Screen) viewChangesSegment(c *ui.Context, ws api.WorkspaceSummary) {
	t := c.Theme()
	ex := theme.Extra(t)

	s.mu.Lock()
	git := s.gitData
	loading := s.gitLoading
	gitErr := s.gitErr
	staged := s.gitStaged
	s.mu.Unlock()

	if loading && git == nil {
		components.LoadingSkeleton(c, 3)
		return
	}
	if gitErr != "" {
		components.ErrorInline(c, gitErr, func() {
			go s.loadGit(context.Background(), ws.ID, "", staged)
		})
	}

	if !ws.IsGit && (git == nil || !git.IsGit) {
		components.EmptyState(c, theme.IconGitBranch,
			i18n.T("ws.git.not_repo_title"),
			i18n.T("ws.git.not_repo_body"),
			i18n.T("ws.tab.files"), func() {
				s.segment = SegmentFiles
			})
		return
	}

	branch := ws.Branch
	headSHA := ws.HeadSHA
	headSubj := ws.HeadSubject
	ahead := ws.Ahead
	behind := ws.Behind
	dirtyCount := ws.DirtyCount
	var files []api.WorkspaceGitFileChange
	if git != nil {
		if git.Branch != "" {
			branch = git.Branch
		}
		if git.HeadSHA != "" {
			headSHA = git.HeadSHA
		}
		if git.HeadSubject != "" {
			headSubj = git.HeadSubject
		}
		ahead = git.Ahead
		behind = git.Behind
		dirtyCount = git.DirtyCount
		files = git.Files
	}
	if branch == "" {
		branch = i18n.T("ws.git.detached")
	}

	// Branch & status summary card.
	components.SectionCard(c, branch, ws.DisplayPath, func() {
		if dirtyCount == 0 {
			components.StatusDotPill(c, i18n.T("ws.git.clean"), components.ToneSuccess)
		} else {
			components.StatusDotPill(c, i18n.Tf("ws.git.dirty_count", map[string]any{"count": dirtyCount}), components.ToneBrand)
		}
	}, func() {
		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			if headSHA != "" {
				components.StatusPill(c, headSHA, components.ToneInfo)
			}
			if ahead > 0 {
				components.StatusPill(c, i18n.Tf("ws.git.ahead", map[string]any{"count": ahead}), components.ToneSuccess)
			}
			if behind > 0 {
				components.StatusPill(c, i18n.Tf("ws.git.behind", map[string]any{"count": behind}), components.ToneWarning)
			}
		})
		if headSubj != "" {
			ui.Text(c, headSubj).FontSize(12.5).LineHeight(1.35).TextColor(t.TextMuted).MaxLines(2)
		}

		// Working vs Staged toggle + full diff CTA.
		modeIdx := 0
		if staged {
			modeIdx = 1
		}
		if components.SegmentedControl(c, &modeIdx, i18n.T("ws.git.mode_working"), i18n.T("ws.git.mode_staged")) {
			components.HapticLight()
			nextStaged := modeIdx == 1
			s.mu.Lock()
			s.gitStaged = nextStaged
			s.mu.Unlock()
			go s.loadGit(context.Background(), ws.ID, "", nextStaged)
		}

		if dirtyCount > 0 {
			fullDiffBtn := components.SecondaryTouchButton(c, i18n.T("ws.git.view_full_diff"), false)
			fullDiffBtn.FillWidth()
			if fullDiffBtn.Clicked() {
				components.HapticLight()
				s.openDiff(ws.ID, "", staged)
			}
		}
	})

	if len(files) == 0 {
		components.EmptyState(c, theme.IconCheck,
			i18n.T("ws.git.clean_title"),
			i18n.T("ws.git.clean_body"),
			i18n.T("common.refresh"), func() {
				go s.loadGit(context.Background(), ws.ID, "", staged)
			})
		return
	}

	components.SectionCard(c, i18n.Tf("ws.git.changed_files_title", map[string]any{"count": len(files)}), i18n.T("ws.git.changed_files_sub"), nil, func() {
		ui.Column(c).FillWidth().Gap(8).Children(func() {
			for _, f := range files {
				f := f
				statusCode, tone := classifyGitFile(f)
				row := ui.Row(c.Key("git_file_"+f.Path)).FillWidth().MinHeight(54).Padding(10, 12).Gap(10).
					Radius(12).Background(ex.MutedBg).Border(0.75, ex.SubtleBorder).AlignItems(ui.Center).
					Role(ui.RoleButton).Label(i18n.Tf("ws.git.open_diff_a11y", map[string]any{"path": f.Path}))
				if row.Pressed() {
					row.Scale(0.99, 0.99)
				}
				row.Children(func() {
					components.StatusPill(c, statusCode, tone)
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, f.Path).FontSize(13).FontWeight(600).TextColor(t.Text).MaxLines(2)
						if f.OrigPath != "" {
							ui.Text(c, i18n.Tf("ws.git.renamed_from", map[string]any{"path": f.OrigPath})).
								FontSize(11).TextColor(t.TextMuted).MaxLines(1)
						}
					})
					if f.Additions != nil || f.Deletions != nil {
						addN, delN := 0, 0
						if f.Additions != nil {
							addN = *f.Additions
						}
						if f.Deletions != nil {
							delN = *f.Deletions
						}
						ui.Row(c).Gap(4).AlignItems(ui.Center).Shrink(0).Children(func() {
							if addN > 0 {
								ui.Text(c, fmt.Sprintf("+%d", addN)).Font("monospace").FontSize(11.5).FontWeight(600).TextColor(t.Success).NoWrap()
							}
							if delN > 0 {
								ui.Text(c, fmt.Sprintf("-%d", delN)).Font("monospace").FontSize(11.5).FontWeight(600).TextColor(t.Danger).NoWrap()
							}
						})
					}
					theme.IconBox(c, 15, ex.TextSubtle, theme.IconChevronRight)
				})
				if row.Clicked() {
					components.HapticLight()
					openStaged := staged
					if !staged && f.Staged && (f.WorktreeStatus == "." || f.WorktreeStatus == " " || f.WorktreeStatus == "") {
						openStaged = true
					}
					s.openDiff(ws.ID, f.Path, openStaged)
				}
			}
		})
	})
}

func (s *Screen) viewCommitsSegment(c *ui.Context, ws api.WorkspaceSummary) {
	t := c.Theme()
	ex := theme.Extra(t)

	s.mu.Lock()
	git := s.gitData
	loading := s.gitLoading
	gitErr := s.gitErr
	staged := s.gitStaged
	s.mu.Unlock()

	if loading && git == nil {
		components.LoadingSkeleton(c, 3)
		return
	}
	if gitErr != "" {
		components.ErrorInline(c, gitErr, func() {
			go s.loadGit(context.Background(), ws.ID, "", staged)
		})
	}
	if git == nil || !git.IsGit || len(git.Commits) == 0 {
		components.EmptyState(c, theme.IconGitBranch,
			i18n.T("ws.commits.empty_title"),
			i18n.T("ws.commits.empty_body"),
			i18n.T("common.refresh"), func() {
				go s.loadGit(context.Background(), ws.ID, "", staged)
			})
		return
	}

	components.SectionCard(c, i18n.Tf("ws.commits.title", map[string]any{"count": len(git.Commits)}), ws.Branch, nil, func() {
		ui.Column(c).FillWidth().Gap(8).Children(func() {
			for _, cm := range git.Commits {
				cm := cm
				ui.Column(c.Key("commit_"+cm.SHA)).FillWidth().Padding(11, 12).Radius(12).Background(ex.MutedBg).
					Border(0.75, ex.SubtleBorder).Gap(5).Children(func() {
					ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
						components.StatusPill(c, cm.ShortSHA, components.ToneInfo)
						ui.Text(c, cm.Author).FontSize(12).FontWeight(500).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
						if dateTxt := shortCommitDate(cm.CommittedAt); dateTxt != "" {
							ui.Text(c, dateTxt).FontSize(11).TextColor(ex.TextSubtle).NoWrap()
						}
					})
					ui.Text(c, cm.Subject).FontSize(13.5).FontWeight(600).LineHeight(1.35).TextColor(t.Text)
				})
			}
		})
	})
}

func (s *Screen) viewDiffReader(c *ui.Context, wsID string, showInlineBack bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)
	plateCol := theme.TerminalPlateColors(t)

	s.mu.Lock()
	target := s.diffTarget
	staged := s.gitStaged
	diffData := s.diffData
	loading := s.diffLoading
	diffErr := s.diffErr
	s.mu.Unlock()

	headerTitle := i18n.T("ws.git.full_diff_title")
	if target != "" {
		headerTitle = target
	}

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(8, 14, 8, 14).Gap(8).Shrink(0).
				BorderWidth(0, 0, 0.75, 0).BorderColor(ex.Divider).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
					if showInlineBack {
						backBtn := components.CompactSecondaryButton(c, i18n.T("ws.back_to_changes"), theme.IconBack, false)
						backBtn.MinHeight(theme.TouchTarget)
						if backBtn.Clicked() {
							components.HapticLight()
							s.mu.Lock()
							s.selectedDiff = false
							s.diffTarget = ""
							s.mu.Unlock()
							return
						}
						ui.Spacer(c)
					} else {
						ui.Text(c, headerTitle).FontSize(13.5).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(2)
					}
					if diffData != nil && strings.TrimSpace(diffData.Diff) != "" {
						shareBtn := components.CompactSecondaryButton(c, i18n.T("ws.share_btn"), theme.IconShare, false)
						shareBtn.MinHeight(theme.TouchTarget)
						if shareBtn.Clicked() {
							components.HapticLight()
							s.shareText(diffData.Diff)
						}
					}
					refBtn := components.CompactIconButton(c, i18n.T("common.refresh"), theme.IconRefresh, loading)
					if refBtn.Clicked() {
						components.HapticLight()
						go s.loadDiffForView(context.Background(), wsID, target, staged)
					}
				})

				if showInlineBack {
					ui.Text(c, headerTitle).FontSize(14.5).FontWeight(700).TextColor(t.Text).MaxLines(2)
				}

				modeIdx := 0
				if staged {
					modeIdx = 1
				}
				if components.SegmentedControl(c, &modeIdx, i18n.T("ws.git.mode_working"), i18n.T("ws.git.mode_staged")) {
					components.HapticLight()
					nextStaged := modeIdx == 1
					s.mu.Lock()
					s.gitStaged = nextStaged
					s.mu.Unlock()
					go s.loadDiffForView(context.Background(), wsID, target, nextStaged)
				}

				if diffErr != "" {
					components.ErrorInline(c, diffErr, func() {
						go s.loadDiffForView(context.Background(), wsID, target, staged)
					})
				}
				if diffData != nil && diffData.DiffTruncated {
					components.StatusBanner(c, components.ToneWarning, i18n.T("ws.diff_truncated"), "", nil)
				}
			})
		})

		ui.Box(c).FillWidth().Grow(1).Basis(0).Padding(8, 12, 12, 12).Children(func() {
			frame := ui.Column(c).Fill().Background(plateCol.Bg).Radius(14).Border(0.75, plateCol.Border).Clip()
			if m.ReadableMaxWidth > 0 {
				frame.MaxWidth(m.ReadableMaxWidth).AlignSelf(ui.Center)
			}
			frame.Children(func() {
				// Slim diff plate toolbar.
				ui.Row(c).FillWidth().Background(plateCol.HeaderBg).Padding(6, 10).Gap(6).
					AlignItems(ui.Center).BorderWidth(0, 0, 0.75, 0).BorderColor(plateCol.Border).Shrink(0).Children(func() {
					ui.Text(c, i18n.T("ws.diff_plate_label")).FontSize(11.5).FontWeight(600).TextColor(plateCol.Ink).NoWrap()
					ui.Spacer(c)
					wrapLbl := i18n.T("terminals.detail.wrap_off")
					if s.diffWrap {
						wrapLbl = i18n.T("terminals.detail.wrap_on")
					}
					wrapBtn := ui.Row(c.Key("ws_diff_wrap")).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
						AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
						Role(ui.RoleButton).Label(wrapLbl).Checked(s.diffWrap)
					wrapBtn.Children(func() {
						ui.Row(c).Height(30).Padding(0, 10).Radius(8).Background(plateCol.PillBg).
							AlignItems(ui.Center).Justify(ui.Center).Children(func() {
							ui.Text(c, wrapLbl).FontSize(11.5).FontWeight(600).TextColor(plateCol.Ink).NoWrap()
						})
					})
					if wrapBtn.Clicked() {
						components.HapticLight()
						s.diffWrap = !s.diffWrap
						s.diffScroll.X = 0
					}
				})

				if loading && diffData == nil {
					ui.Column(c).FillWidth().Padding(14, 14).Children(func() {
						components.LoadingSkeleton(c, 3)
					})
					return
				}
				rawDiff := ""
				if diffData != nil {
					rawDiff = diffData.Diff
				}
				if strings.TrimSpace(rawDiff) == "" {
					ui.Column(c).FillWidth().Grow(1).Basis(0).Padding(14, 14).Children(func() {
						ui.Text(c, i18n.T("ws.diff_empty")).Font("monospace").FontSize(12).TextColor(plateCol.Muted)
					})
					return
				}

				lines := strings.Split(strings.TrimRight(rawDiff, "\n"), "\n")
				renderDiffLines := func(noWrap bool) {
					ui.Column(c).Padding(8, 10, 14, 10).Gap(1).Children(func() {
						for idx, line := range lines {
							fg, bg := diffLineColors(line, plateCol)
							row := ui.Box(c.Key(idx)).FillWidth().Padding(1, 6).Radius(4)
							if bg != ui.Transparent {
								row.Background(bg)
							}
							row.Children(func() {
								txt := ui.Text(c, line).Font("monospace").FontSize(11.5).LineHeight(1.42).TextColor(fg)
								if noWrap {
									txt.NoWrap()
								}
							})
						}
					})
				}

				if s.diffWrap {
					ui.Scroll(c.Key("ws_diff_scroll_wrap")).FillWidth().Grow(1).Basis(0).TrackScroll(&s.diffScroll).Children(func() {
						renderDiffLines(false)
					})
				} else {
					ui.ScrollBoth(c.Key("ws_diff_scroll_both")).FillWidth().Grow(1).Basis(0).TrackScroll(&s.diffScroll).Children(func() {
						renderDiffLines(true)
					})
				}
			})
		})
	})
}

func classifyGitFile(f api.WorkspaceGitFileChange) (string, components.Tone) {
	if f.Untracked {
		return "?", components.ToneInfo
	}
	code := strings.TrimSpace(strings.ReplaceAll(f.IndexStatus+f.WorktreeStatus, ".", ""))
	if code == "" {
		code = "M"
	}
	switch {
	case strings.Contains(code, "A"):
		return code, components.ToneSuccess
	case strings.Contains(code, "D"):
		return code, components.ToneDanger
	case strings.Contains(code, "R"):
		return code, components.ToneBrand
	default:
		return code, components.ToneWarning
	}
}

func diffLineColors(line string, plate theme.TerminalPalette) (fg, bg ui.Color) {
	switch {
	case strings.HasPrefix(line, "+++") || strings.HasPrefix(line, "---") || strings.HasPrefix(line, "diff --git") || strings.HasPrefix(line, "index "):
		return plate.Muted, ui.Transparent
	case strings.HasPrefix(line, "@@"):
		return plate.DiffHunkFg, plate.DiffHunkBg
	case strings.HasPrefix(line, "+"):
		return plate.DiffAddFg, plate.DiffAddBg
	case strings.HasPrefix(line, "-"):
		return plate.DiffDelFg, plate.DiffDelBg
	default:
		return plate.Ink, ui.Transparent
	}
}

func shortCommitDate(iso string) string {
	iso = strings.TrimSpace(iso)
	if len(iso) >= 10 {
		return iso[:10]
	}
	return iso
}
