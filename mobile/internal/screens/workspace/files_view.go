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

func (s *Screen) loadTree(ctx context.Context, wsID, relPath, query string) {
	cl := s.activeClient()
	if cl == nil || cl.Mode() != api.AuthModeCompanion || wsID == "" {
		return
	}
	s.mu.Lock()
	s.treeGen++
	gen := s.treeGen
	s.treePath = relPath
	s.treeQuery = query
	s.treeLoading = true
	s.treeErr = ""
	s.mu.Unlock()
	s.notify()

	res, err := cl.GetCompanionWorkspaceTree(ctx, wsID, relPath, query)
	s.mu.Lock()
	if s.activeClient() != cl || s.selectedWSID != wsID || s.treeGen != gen {
		s.mu.Unlock()
		return
	}
	s.treeLoading = false
	if err != nil {
		s.treeErr = api.PresentError(err)
	} else {
		cp := res
		s.treeData = &cp
		s.treeErr = ""
	}
	s.mu.Unlock()
	s.notify()
}

func (s *Screen) openFile(wsID, relPath string) {
	s.mu.Lock()
	s.selectedFile = relPath
	s.fileData = nil
	s.fileErr = ""
	s.fileLoading = true
	s.mu.Unlock()
	s.enqueueUI(func() {
		s.fileFilter = ""
		s.fileScroll.X = 0
		s.fileScroll.Y = 0
	})
	if s.deps.OnOpenFile != nil {
		s.deps.OnOpenFile(wsID, relPath)
	}
	go s.loadFile(context.Background(), wsID, relPath)
}

func (s *Screen) loadFile(ctx context.Context, wsID, relPath string) {
	cl := s.activeClient()
	if cl == nil || cl.Mode() != api.AuthModeCompanion || wsID == "" || relPath == "" {
		return
	}
	s.mu.Lock()
	s.fileGen++
	gen := s.fileGen
	s.fileLoading = true
	s.fileErr = ""
	s.mu.Unlock()
	s.notify()

	res, err := cl.GetCompanionWorkspaceFile(ctx, wsID, relPath, 0)
	s.mu.Lock()
	if s.activeClient() != cl || s.selectedWSID != wsID || s.fileGen != gen {
		s.mu.Unlock()
		return
	}
	s.fileLoading = false
	if err != nil {
		s.fileErr = api.PresentError(err)
	} else {
		cp := res
		s.fileData = &cp
		s.fileErr = ""
	}
	s.mu.Unlock()
	s.notify()
}

func (s *Screen) viewFilesSegment(c *ui.Context, ws api.WorkspaceSummary) {
	t := c.Theme()
	ex := theme.Extra(t)

	s.mu.Lock()
	tree := s.treeData
	curPath := s.treePath
	loading := s.treeLoading
	treeErr := s.treeErr
	s.mu.Unlock()

	// Search bar for filename filtering within the confined workspace.
	ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
		ui.TextInput(c.Key("ws_tree_search_"+ws.ID), &s.treeSearchEdit).Grow(1).Basis(0).MinHeight(44).
			Placeholder(i18n.T("ws.files.search_placeholder")).
			Label(i18n.T("ws.files.search_a11y"))
		trimmed := strings.TrimSpace(s.treeSearchEdit)
		if trimmed != s.lastTreeQuery {
			s.lastTreeQuery = trimmed
			go s.loadTree(context.Background(), ws.ID, curPath, trimmed)
		}
		if trimmed != "" {
			clearBtn := components.CompactSecondaryButton(c, i18n.T("ws.files.clear_search"), nil, false)
			clearBtn.MinHeight(theme.TouchTarget)
			if clearBtn.Clicked() {
				s.treeSearchEdit = ""
				s.lastTreeQuery = ""
				go s.loadTree(context.Background(), ws.ID, curPath, "")
			}
		}
	})

	// Breadcrumb path navigation row.
	ui.ScrollHorizontal(c).FillWidth().Children(func() {
		ui.Row(c).Gap(6).AlignItems(ui.Center).Padding(2, 1).Children(func() {
			rootActive := curPath == ""
			rootBg := ex.MutedBg
			rootFg := t.TextMuted
			if rootActive {
				rootBg = t.Accent
				rootFg = t.AccentText
			}
			rootBtn := ui.Row(c.Key("crumb_root")).MinHeight(32).Padding(4, 9).Radius(6).
				Background(rootBg).AlignItems(ui.Center).Shrink(0).
				Role(ui.RoleButton).Label(ws.Name)
			rootBtn.Children(func() {
				ui.Text(c, ws.Name).FontSize(12).FontWeight(600).TextColor(rootFg).NoWrap()
			})
			if rootBtn.Clicked() && !rootActive {
				components.HapticLight()
				go s.loadTree(context.Background(), ws.ID, "", s.lastTreeQuery)
			}

			if curPath != "" {
				parts := strings.Split(curPath, "/")
				acc := ""
				for i, part := range parts {
					if i == 0 {
						acc = part
					} else {
						acc += "/" + part
					}
					target := acc
					isLast := i == len(parts)-1
					ui.Text(c, "/").FontSize(12).TextColor(ex.TextSubtle).NoWrap()
					pBg := ex.MutedBg
					pFg := t.TextMuted
					if isLast {
						pBg = t.Accent
						pFg = t.AccentText
					}
					pBtn := ui.Row(c.Key("crumb_"+target)).MinHeight(32).Padding(4, 9).Radius(6).
						Background(pBg).AlignItems(ui.Center).Shrink(0).
						Role(ui.RoleButton).Label(part)
					pBtn.Children(func() {
						ui.Text(c, part).FontSize(12).FontWeight(600).TextColor(pFg).NoWrap()
					})
					if pBtn.Clicked() && !isLast {
						components.HapticLight()
						go s.loadTree(context.Background(), ws.ID, target, s.lastTreeQuery)
					}
				}
			}
		})
	})

	if treeErr != "" {
		components.ErrorInline(c, treeErr, func() {
			go s.loadTree(context.Background(), ws.ID, curPath, s.lastTreeQuery)
		})
	}
	if loading && tree == nil {
		components.LoadingSkeleton(c, 3)
		return
	}
	if tree == nil || len(tree.Entries) == 0 {
		components.EmptyState(c, theme.IconFolder,
			i18n.T("ws.files.empty_title"),
			i18n.T("ws.files.empty_body"),
			i18n.T("common.refresh"), func() {
				go s.loadTree(context.Background(), ws.ID, curPath, s.lastTreeQuery)
			})
		return
	}

	if tree.Truncated {
		components.StatusBanner(c, components.ToneInfo, i18n.Tf("ws.files.truncated", map[string]any{"count": len(tree.Entries)}), "", nil)
	}

	components.GroupedCard(c, func() {
		if curPath != "" {
			upRow := ui.Row(c.Key("dir_up")).FillWidth().MinHeight(50).Padding(10, 14).Gap(10).
				AlignItems(ui.Center).Role(ui.RoleButton).Label(i18n.T("ws.files.up_dir"))
			upRow.Children(func() {
				theme.IconBox(c, 16, t.TextMuted, theme.IconBack)
				ui.Text(c, i18n.T("ws.files.up_dir")).FontSize(13.5).FontWeight(600).TextColor(t.TextMuted).Grow(1).Basis(0)
			})
			if upRow.Clicked() {
				components.HapticLight()
				go s.loadTree(context.Background(), ws.ID, tree.ParentPath, s.lastTreeQuery)
			}
			components.InsetDivider(c, 14)
		}

		for idx, entry := range tree.Entries {
			entry := entry
			if idx > 0 {
				components.InsetDivider(c, 14)
			}
			isDir := entry.Kind == "dir"
			row := ui.Row(c.Key("entry_"+entry.Path)).FillWidth().MinHeight(52).Padding(10, 14).Gap(10).
				AlignItems(ui.Center).Role(ui.RoleButton).Label(entry.Name)
			if row.Pressed() {
				row.Background(t.SurfacePressed)
			}
			row.Children(func() {
				iconCol := t.TextMuted
				iconFn := theme.IconLibrary
				if isDir {
					iconCol = ex.Info
					iconFn = theme.IconFolder
				} else if entry.Restricted {
					iconCol = t.Warning
					iconFn = theme.IconLock
				}
				theme.IconBox(c, 18, iconCol, iconFn)

				ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
					ui.Text(c, entry.Name).FontSize(13.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
					if entry.Path != entry.Name && s.lastTreeQuery != "" {
						ui.Text(c, entry.Path).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
					} else if !isDir && !entry.Restricted {
						ui.Text(c, formatByteCount(entry.SizeBytes)).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
					}
				})

				if entry.Restricted {
					components.StatusPill(c, i18n.T("ws.files.restricted_badge"), components.ToneWarning)
				} else {
					theme.IconBox(c, 15, ex.TextSubtle, theme.IconChevronRight)
				}
			})
			if row.Clicked() {
				components.HapticLight()
				if entry.Restricted {
					s.mu.Lock()
					s.inlineNotice = i18n.Tf("ws.files.restricted_notice", map[string]any{"name": entry.Name})
					s.mu.Unlock()
					continue
				}
				if isDir {
					go s.loadTree(context.Background(), ws.ID, entry.Path, "")
				} else {
					s.openFile(ws.ID, entry.Path)
				}
			}
		}
	})
}

func (s *Screen) viewFileReader(c *ui.Context, wsID, relPath string, showInlineBack bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)
	plateCol := theme.TerminalPlateColors(t)

	s.mu.Lock()
	file := s.fileData
	loading := s.fileLoading
	fileErr := s.fileErr
	s.mu.Unlock()

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(8, 14, 8, 14).Gap(8).Shrink(0).
				BorderWidth(0, 0, 0.75, 0).BorderColor(ex.Divider).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(6).Children(func() {
					if showInlineBack {
						backBtn := components.CompactSecondaryButton(c, i18n.T("ws.back_to_files"), theme.IconBack, false)
						backBtn.MinHeight(theme.TouchTarget)
						if backBtn.Clicked() {
							components.HapticLight()
							s.mu.Lock()
							s.selectedFile = ""
							s.fileData = nil
							s.fileErr = ""
							s.mu.Unlock()
							return
						}
						ui.Spacer(c)
					} else {
						ui.Text(c, relPath).FontSize(13.5).FontWeight(600).TextColor(t.Text).Grow(1).Basis(0).MaxLines(2)
					}
					if file != nil && !file.IsBinary && file.Content != "" {
						shareBtn := components.CompactSecondaryButton(c, i18n.T("ws.share_btn"), theme.IconShare, false)
						shareBtn.MinHeight(theme.TouchTarget)
						if shareBtn.Clicked() {
							components.HapticLight()
							s.shareText(file.Content)
						}
					}
					refBtn := components.CompactIconButton(c, i18n.T("common.refresh"), theme.IconRefresh, loading)
					if refBtn.Clicked() {
						components.HapticLight()
						go s.loadFile(context.Background(), wsID, relPath)
					}
				})

				ui.Column(c).FillWidth().Gap(4).Children(func() {
					if showInlineBack {
						ui.Text(c, relPath).FontSize(14.5).FontWeight(700).TextColor(t.Text).MaxLines(2)
					}
					if file != nil {
						ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
							if file.Language != "" {
								components.StatusPill(c, file.Language, components.ToneInfo)
							}
							components.StatusPill(c, formatByteCount(file.SizeBytes), components.ToneNeutral)
							if !file.IsBinary {
								components.StatusPill(c, i18n.Tf("terminals.detail.lines_count", map[string]any{"count": file.LineCount}), components.ToneNeutral)
							}
						})
					}
				})

				if file != nil && !file.IsBinary && file.Content != "" {
					ui.TextInput(c.Key("ws_file_filter_"+relPath), &s.fileFilter).FillWidth().MinHeight(42).
						Placeholder(i18n.T("ws.file.filter_placeholder")).
						Label(i18n.T("ws.file.filter_a11y"))
				}

				if fileErr != "" {
					components.ErrorInline(c, fileErr, func() {
						go s.loadFile(context.Background(), wsID, relPath)
					})
				}
				if file != nil && file.Truncated {
					components.StatusBanner(c, components.ToneWarning, i18n.T("ws.file.truncated"), "", nil)
				}
			})
		})

		ui.Box(c).FillWidth().Grow(1).Basis(0).Padding(8, 12, 12, 12).Children(func() {
			frame := ui.Column(c).Fill().Background(plateCol.Bg).Radius(14).Border(0.75, plateCol.Border).Clip()
			if m.ReadableMaxWidth > 0 {
				frame.MaxWidth(m.ReadableMaxWidth).AlignSelf(ui.Center)
			}
			frame.Children(func() {
				ui.Row(c).FillWidth().Background(plateCol.HeaderBg).Padding(6, 10).Gap(6).
					AlignItems(ui.Center).BorderWidth(0, 0, 0.75, 0).BorderColor(plateCol.Border).Shrink(0).Children(func() {
					ui.Text(c, i18n.T("ws.file.readonly_badge")).FontSize(11.5).FontWeight(600).TextColor(plateCol.Ink).NoWrap()
					ui.Spacer(c)
					wrapLbl := i18n.T("terminals.detail.wrap_off")
					if s.fileWrap {
						wrapLbl = i18n.T("terminals.detail.wrap_on")
					}
					wrapBtn := ui.Row(c.Key("ws_file_wrap")).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
						AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
						Role(ui.RoleButton).Label(wrapLbl).Checked(s.fileWrap)
					wrapBtn.Children(func() {
						ui.Row(c).Height(30).Padding(0, 10).Radius(8).Background(plateCol.PillBg).
							AlignItems(ui.Center).Justify(ui.Center).Children(func() {
							ui.Text(c, wrapLbl).FontSize(11.5).FontWeight(600).TextColor(plateCol.Ink).NoWrap()
						})
					})
					if wrapBtn.Clicked() {
						components.HapticLight()
						s.fileWrap = !s.fileWrap
						s.fileScroll.X = 0
					}
				})

				if loading && file == nil {
					ui.Column(c).FillWidth().Padding(14, 14).Children(func() {
						components.LoadingSkeleton(c, 3)
					})
					return
				}
				if file == nil {
					return
				}
				if file.IsBinary {
					ui.Column(c).FillWidth().Grow(1).Basis(0).Padding(16, 16).Children(func() {
						ui.Text(c, i18n.T("ws.file.binary_notice")).Font("monospace").FontSize(12).TextColor(plateCol.Muted)
					})
					return
				}

				lines := strings.Split(file.Content, "\n")
				needle := strings.ToLower(strings.TrimSpace(s.fileFilter))
				var numbered strings.Builder
				matches := 0
				for i, line := range lines {
					if needle != "" && !strings.Contains(strings.ToLower(line), needle) {
						continue
					}
					matches++
					fmt.Fprintf(&numbered, "%4d  %s\n", i+1, line)
				}
				rendered := strings.TrimRight(numbered.String(), "\n")
				if rendered == "" {
					ui.Column(c).FillWidth().Grow(1).Basis(0).Padding(14, 14).Children(func() {
						ui.Text(c, i18n.T("ws.file.filter_no_matches")).Font("monospace").FontSize(12).TextColor(plateCol.Muted)
					})
					return
				}
				if needle != "" {
					ui.Row(c).FillWidth().Padding(5, 10).Background(plateCol.HeaderBg).BorderWidth(0, 0, 0.75, 0).BorderColor(plateCol.Border).Children(func() {
						ui.Text(c, i18n.Tf("ws.file.filter_matches", map[string]any{"count": matches})).
							FontSize(11).FontWeight(600).TextColor(plateCol.Muted)
					})
				}

				if s.fileWrap {
					ui.Scroll(c.Key("ws_file_scroll_wrap")).FillWidth().Grow(1).Basis(0).TrackScroll(&s.fileScroll).Children(func() {
						ui.Column(c).FillWidth().Padding(10, 12, 16, 12).Children(func() {
							ui.Text(c, rendered).Font("monospace").FontSize(11.5).LineHeight(1.48).TextColor(plateCol.Ink)
						})
					})
				} else {
					ui.ScrollBoth(c.Key("ws_file_scroll_both")).FillWidth().Grow(1).Basis(0).TrackScroll(&s.fileScroll).Children(func() {
						ui.Column(c).Padding(10, 16, 16, 12).Children(func() {
							ui.Text(c, rendered).Font("monospace").FontSize(11.5).LineHeight(1.48).TextColor(plateCol.Ink).NoWrap()
						})
					})
				}
			})
		})
	})
}
