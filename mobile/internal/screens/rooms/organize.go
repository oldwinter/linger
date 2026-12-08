package rooms

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

type roomActionContext struct {
	Room                  api.RoomListItem
	SectionKind           state.RoomSectionKind
	CustomSectionID       string
	SectionRoomIDs        []string
	AllVisibleUnpinnedIDs []string
}

func sortModeLabel(mode config.RoomSidebarSortMode) string {
	switch mode {
	case config.RoomSortModeRunningFirst:
		return i18n.T("rooms.org.sort_running_first")
	case config.RoomSortModeManual:
		return i18n.T("rooms.org.sort_manual")
	default:
		return i18n.T("rooms.org.sort_default")
	}
}

func sectionDisplayTitle(sec state.RoomSection) string {
	switch sec.Kind {
	case state.SectionKindRunning:
		return i18n.T("rooms.org.section_running")
	case state.SectionKindPinned:
		return i18n.T("rooms.org.section_pinned")
	case state.SectionKindCustom:
		return sec.Name
	default:
		return i18n.T("rooms.org.section_other")
	}
}

func formatCompactCount(n int64) string {
	if n > 99 {
		return "99+"
	}
	return fmt.Sprintf("%d", n)
}

func (ctl *Controller) renderOrganizeTriggerButton(c *ui.Context, org config.RoomSidebarOrganization, visibleUnpinnedIDs []string) {
	t := c.Theme()
	ex := theme.Extra(t)
	isNonDefault := org.SortMode != config.RoomSortModeDefault

	bg := ex.MutedBg
	fg := t.TextMuted
	if t.Dark {
		bg = ex.ElevatedBg
	}
	if isNonDefault {
		bg = ex.BrandTint
		fg = ex.BrandText
	}

	a11y := i18n.Tf("rooms.org.button_a11y", map[string]any{"mode": sortModeLabel(org.SortMode)})
	btn := ui.Row(c.Key("rooms_organize_btn")).Size(theme.TouchTarget, theme.TouchTarget).
		AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
		Role(ui.RoleButton).Label(a11y)
	if btn.Pressed() {
		bg = t.SurfacePressed
	}
	if isNonDefault {
		dotCol := ex.Brand
		halo := t.Background
		btn.DrawOver(func(p *ui.Painter, r ui.Rect) {
			const dot = float32(7)
			dx := r.X + r.W - dot - 4
			dy := r.Y + 4
			p.Fill(ui.Rect{X: dx - 1.5, Y: dy - 1.5, W: dot + 3, H: dot + 3}, halo, (dot+3)/2)
			p.Fill(ui.Rect{X: dx, Y: dy, W: dot, H: dot}, dotCol, dot/2)
		})
	}
	btn.Children(func() {
		inner := ui.Row(c).Size(38, 38).Radius(19).Background(bg).
			AlignItems(ui.Center).Justify(ui.Center)
		if t.Dark && !isNonDefault {
			inner.Border(0.5, ex.SubtleBorder)
		}
		inner.Children(func() {
			theme.IconBox(c, 17, fg, theme.IconSort)
		})
	})
	if btn.Clicked() {
		components.HapticLight()
		ctl.mu.Lock()
		ctl.orgVisibleUnpinnedIDs = append([]string(nil), visibleUnpinnedIDs...)
		ctl.orgMenuOpen = true
		ctl.mu.Unlock()
	}
}

func (ctl *Controller) renderActiveSortModeBar(c *ui.Context, org config.RoomSidebarOrganization) {
	if org.SortMode == config.RoomSortModeDefault {
		return
	}
	t := c.Theme()
	ex := theme.Extra(t)
	modeLbl := sortModeLabel(org.SortMode)

	ui.Row(c.Key("rooms_sort_indicator")).FillWidth().Padding(2, 4, 2, 4).Gap(8).
		AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
		components.StatusDotPill(c, i18n.Tf("rooms.org.active_sort_pill", map[string]any{"mode": modeLbl}), components.ToneBrand)

		resetBtn := ui.Row(c.Key("rooms_sort_reset")).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
			AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
			Role(ui.RoleButton).Label(i18n.T("rooms.org.restore_default"))
		if resetBtn.Pressed() {
			resetBtn.Scale(0.97, 0.97)
		}
		resetBtn.Children(func() {
			bg := ex.MutedBg
			if t.Dark {
				bg = ex.ElevatedBg
			}
			ui.Row(c).Height(30).Padding(0, 12).Radius(15).Background(bg).
				AlignItems(ui.Center).Justify(ui.Center).Children(func() {
				ui.Text(c, i18n.T("rooms.org.restore_default")).FontSize(12).FontWeight(600).TextColor(t.Text).NoWrap()
			})
		})
		if resetBtn.Clicked() {
			components.HapticLight()
			_ = ctl.store.SetRoomSortMode(config.RoomSortModeDefault, nil)
		}
	})
}

func (ctl *Controller) renderSectionHeader(c *ui.Context, sec state.RoomSection, org config.RoomSidebarOrganization, inSplitPane bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	title := sectionDisplayTitle(sec)

	padH := float32(4)
	if inSplitPane {
		padH = 2
	}

	ui.Row(c.Key("sec_hdr_"+sec.ID)).FillWidth().MinHeight(theme.TouchTarget).Padding(2, padH, 0, padH).Gap(4).
		AlignItems(ui.Center).Children(func() {
		toggleA11y := i18n.Tf("rooms.org.section_toggle_a11y", map[string]any{"name": title})
		if sec.Collapsed {
			if sec.Summary.ActiveWorkCount > 0 {
				toggleA11y += ", " + i18n.Tf("rooms.org.section_running_a11y", map[string]any{
					"count": sec.Summary.ActiveWorkCount,
					"name":  title,
				})
			}
			if sec.Summary.UnreadCount > 0 {
				toggleA11y += ", " + i18n.Tf("rooms.org.section_unread_a11y", map[string]any{
					"count": sec.Summary.UnreadCount,
					"name":  title,
				})
			}
		}
		toggleBtn := ui.Row(c.Key("sec_toggle_"+sec.ID)).Grow(1).Basis(0).MinHeight(theme.TouchTarget).
			Padding(4, 6).Radius(12).AlignItems(ui.Center).Gap(6).Clip().
			Role(ui.RoleButton).Label(toggleA11y)
		if toggleBtn.Pressed() {
			toggleBtn.Background(t.SurfaceHover)
		}
		toggleBtn.Children(func() {
			chev := theme.IconChevronDown
			if sec.Collapsed {
				chev = theme.IconChevronRight
			}
			theme.IconBox(c, 13, t.TextMuted, chev)
			if sec.Kind == state.SectionKindRunning {
				dotCol := t.Success
				if sec.Summary.HasWaitingApproval {
					dotCol = t.Warning
				}
				ui.Box(c).Size(6.5, 6.5).Radius(3.25).Background(dotCol).Shrink(0)
			}
			ui.Text(c, title).FontSize(12.5).FontWeight(600).LetterSpacing(0.15).
				TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)

			if sec.Collapsed {
				if sec.Summary.ActiveWorkCount > 0 {
					fg := t.Success
					if sec.Summary.HasWaitingApproval {
						fg = t.Warning
					}
					runTxt := formatCompactCount(int64(sec.Summary.ActiveWorkCount))
					ui.Row(c).Height(20).Padding(0, 7).Radius(10).
						Background(t.Surface).Border(0.75, fg.Alpha(0.32)).
						AlignItems(ui.Center).Gap(4.5).Shrink(0).
						Role(ui.RoleStatus).Label(i18n.Tf("rooms.org.section_running_a11y", map[string]any{
						"count": sec.Summary.ActiveWorkCount,
						"name":  title,
					})).Children(func() {
						ui.Box(c).Size(6, 6).Radius(3).Background(fg).Shrink(0)
						ui.Text(c, runTxt).FontSize(11).FontWeight(700).TextColor(fg).NoWrap()
					})
				}
				if sec.Summary.UnreadCount > 0 {
					unreadTxt := formatCompactCount(sec.Summary.UnreadCount)
					ui.Row(c).MinWidth(20).Height(20).Padding(0, 6).Radius(10).
						Background(ex.Brand).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
						Role(ui.RoleStatus).Label(i18n.Tf("rooms.org.section_unread_a11y", map[string]any{
						"count": sec.Summary.UnreadCount,
						"name":  title,
					})).Children(func() {
						ui.Text(c, unreadTxt).FontSize(11).FontWeight(700).TextColor(ex.OnBrand).NoWrap()
					})
				}
			}
		})
		if toggleBtn.Clicked() {
			components.HapticLight()
			_ = ctl.store.ToggleRoomSectionCollapsed(sec.ID)
		}

		if sec.Kind == state.SectionKindCustom {
			var customSec config.RoomCustomSection
			for _, cs := range org.CustomSections {
				if cs.ID == sec.CustomSectionID {
					customSec = cs
					break
				}
			}
			if customSec.ID != "" {
				actA11y := i18n.Tf("rooms.org.section_actions_a11y", map[string]any{"name": customSec.Name})
				actBtn := ui.Row(c.Key("sec_act_"+customSec.ID)).Size(theme.TouchTarget, theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
					Role(ui.RoleButton).Label(actA11y)
				actBtn.Children(func() {
					halo := ui.Row(c).Size(32, 32).Radius(16).AlignItems(ui.Center).Justify(ui.Center)
					if actBtn.Pressed() {
						halo.Background(t.SurfacePressed)
					}
					halo.Children(func() {
						theme.IconBox(c, 15, t.TextMuted, theme.IconMoreHorizontal)
					})
				})
				if actBtn.Clicked() {
					components.HapticLight()
					ctl.mu.Lock()
					ctl.sectionActionTarget = customSec
					ctl.sectionActionOpen = true
					ctl.mu.Unlock()
				}
			}
		}
	})
}

func (ctl *Controller) openRoomOrganizeActions(ctx roomActionContext) {
	components.HapticLight()
	ctl.mu.Lock()
	ctl.roomActionTarget = ctx
	ctl.roomActionOpen = true
	ctl.mu.Unlock()
	ctl.store.Notify()
}

func (ctl *Controller) openCreateSectionSheet(initialRoomID string) {
	ctl.mu.Lock()
	ctl.sectionEditorRename = false
	ctl.sectionEditorID = ""
	ctl.sectionEditorName = ""
	ctl.sectionEditorInitRoom = strings.TrimSpace(initialRoomID)
	ctl.sectionEditorErr = ""
	ctl.sectionEditorOpen = true
	ctl.mu.Unlock()
}

func (ctl *Controller) openRenameSectionSheet(sec config.RoomCustomSection) {
	ctl.mu.Lock()
	ctl.sectionEditorRename = true
	ctl.sectionEditorID = sec.ID
	ctl.sectionEditorName = sec.Name
	ctl.sectionEditorInitRoom = ""
	ctl.sectionEditorErr = ""
	ctl.sectionEditorOpen = true
	ctl.mu.Unlock()
}

func (ctl *Controller) viewOrganizeSheets(c *ui.Context, snap state.Snapshot) {
	ctl.viewOrganizeRootSheet(c, snap)
	ctl.viewManageSectionsSheet(c, snap)
	ctl.viewSectionEditorSheet(c, snap)
	ctl.viewSectionActionSheet(c)
	ctl.viewSectionDeleteConfirmSheet(c)
	ctl.viewRoomActionSheet(c, snap)
	ctl.viewRoomMoveSectionSheet(c, snap)
}

func (ctl *Controller) viewOrganizeRootSheet(c *ui.Context, snap state.Snapshot) {
	org := snap.RoomOrganization
	modeLabel := sortModeLabel(org.SortMode)
	summary := i18n.Tf("rooms.org.sheet_summary", map[string]any{"mode": modeLabel})
	if len(org.CustomSections) > 0 {
		summary = i18n.Tf("rooms.org.sheet_summary_sections", map[string]any{
			"mode":  modeLabel,
			"count": len(org.CustomSections),
		})
	}

	formatModeOption := func(mode config.RoomSidebarSortMode, label string) string {
		if org.SortMode == mode {
			return "✓ " + label
		}
		return label
	}

	ctl.mu.Lock()
	visibleUnpinned := append([]string(nil), ctl.orgVisibleUnpinnedIDs...)
	ctl.mu.Unlock()

	actions := []mobile.Action{
		{
			Label: formatModeOption(config.RoomSortModeDefault, i18n.T("rooms.org.sort_default")),
			OnTap: func() {
				components.HapticLight()
				_ = ctl.store.SetRoomSortMode(config.RoomSortModeDefault, visibleUnpinned)
			},
		},
		{
			Label: formatModeOption(config.RoomSortModeRunningFirst, i18n.T("rooms.org.sort_running_first")),
			OnTap: func() {
				components.HapticLight()
				_ = ctl.store.SetRoomSortMode(config.RoomSortModeRunningFirst, visibleUnpinned)
			},
		},
		{
			Label: formatModeOption(config.RoomSortModeManual, i18n.T("rooms.org.sort_manual")),
			OnTap: func() {
				components.HapticLight()
				_ = ctl.store.SetRoomSortMode(config.RoomSortModeManual, visibleUnpinned)
			},
		},
		{
			Label: i18n.T("rooms.org.new_section"),
			OnTap: func() {
				components.HapticLight()
				ctl.openCreateSectionSheet("")
			},
		},
	}

	if len(org.CustomSections) > 0 {
		actions = append(actions, mobile.Action{
			Label: i18n.Tf("rooms.org.manage_sections", map[string]any{"count": len(org.CustomSections)}),
			OnTap: func() {
				components.HapticLight()
				ctl.mu.Lock()
				ctl.manageSectionsOpen = true
				ctl.mu.Unlock()
			},
		})
	}

	components.ActionSheet(c, &ctl.orgMenuOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("rooms.org.sheet_title"),
		Message: summary,
		Cancel:  i18n.T("common.cancel"),
	}, actions...)
}

func (ctl *Controller) viewManageSectionsSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	org := snap.RoomOrganization
	mobile.Sheet(c, &ctl.manageSectionsOpen, mobile.SheetOptions{
		Detents: []float32{0.62, 0.88},
		Label:   i18n.T("rooms.org.manage_title"),
	}, func() {
		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			layout.ReadableWrap(c, layout.Of(c).SheetMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(12).Children(func() {
					ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
						ui.Text(c, i18n.T("rooms.org.manage_title")).FontSize(18).Bold().TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
						addBtn := components.CompactPrimaryButton(c, i18n.T("common.add"), theme.IconPlus, len(org.CustomSections) >= config.MaxRoomCustomSections)
						if addBtn.Clicked() {
							components.HapticLight()
							ctl.manageSectionsOpen = false
							ctl.openCreateSectionSheet("")
						}
					})
					ui.Text(c, i18n.T("rooms.org.manage_subtitle")).FontSize(13).LineHeight(1.4).TextColor(t.TextMuted)
					if len(org.CustomSections) == 0 {
						ui.Text(c, i18n.T("rooms.org.manage_empty")).FontSize(13.5).TextColor(t.TextMuted)
						return
					}
					components.GroupedCard(c, func() {
						for idx, sec := range org.CustomSections {
							sec := sec
							if idx > 0 {
								components.InsetDivider(c, 16)
							}
							ui.Row(c.Key("manage_sec_"+sec.ID)).FillWidth().MinHeight(58).Padding(10, 14).Gap(8).
								Background(t.Surface).AlignItems(ui.Center).Clip().Children(func() {
								ui.Column(c).Grow(1).Basis(0).Clip().Gap(2).Children(func() {
									ui.Text(c, sec.Name).FontSize(15).FontWeight(600).TextColor(t.Text).MaxLines(1)
									ui.Text(c, i18n.Tf("rooms.org.section_count", map[string]any{"count": len(sec.RoomIDs)})).
										FontSize(12).TextColor(t.TextMuted).MaxLines(1)
								})
								renameBtn := components.CompactSecondaryButton(c, i18n.T("common.edit"), nil, false)
								renameBtn.Shrink(0)
								if renameBtn.Clicked() {
									components.HapticLight()
									ctl.manageSectionsOpen = false
									ctl.openRenameSectionSheet(sec)
								}
								delBtn := components.DangerTouchButton(c, i18n.T("common.delete"), false)
								delBtn.MinHeight(theme.TouchTarget).Padding(7, 12).Shrink(0)
								if delBtn.Clicked() {
									components.HapticLight()
									ctl.manageSectionsOpen = false
									ctl.mu.Lock()
									ctl.sectionDeleteTarget = sec
									ctl.sectionDeleteConfirmOpen = true
									ctl.mu.Unlock()
								}
							})
						}
					})
				})
			})
		})
	})
}

func (ctl *Controller) viewSectionEditorSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	ctl.mu.Lock()
	isRename := ctl.sectionEditorRename
	editID := ctl.sectionEditorID
	initRoom := ctl.sectionEditorInitRoom
	errMsg := ctl.sectionEditorErr
	ctl.mu.Unlock()

	title := i18n.T("rooms.org.create_title")
	submitLabel := i18n.T("rooms.org.create_btn")
	if isRename {
		title = i18n.T("rooms.org.rename_title")
		submitLabel = i18n.T("common.save")
	}

	mobile.Sheet(c, &ctl.sectionEditorOpen, mobile.SheetOptions{
		Detents: []float32{0.48, 0.72},
		Label:   title,
	}, func() {
		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			layout.ReadableWrap(c, layout.Of(c).SheetMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(12).Children(func() {
					ui.Text(c, title).FontSize(18).Bold().TextColor(t.Text)
					if !isRename {
						ui.Text(c, i18n.T("rooms.org.create_subtitle")).FontSize(13).LineHeight(1.4).TextColor(t.TextMuted)
					}
					if errMsg != "" {
						components.ErrorInline(c, errMsg, nil)
					}
					field := components.FormField(c.Key("sec_name_input"), i18n.T("rooms.org.section_name_label"),
						i18n.T("rooms.org.section_name_placeholder"), &ctl.sectionEditorName, false)
					if field.Changed() && errMsg != "" {
						ctl.mu.Lock()
						ctl.sectionEditorErr = ""
						ctl.mu.Unlock()
					}
					ui.Row(c).FillWidth().Gap(8).Children(func() {
						cancelBtn := components.SecondaryTouchButton(c, i18n.T("common.cancel"), false)
						cancelBtn.Grow(1).Basis(0)
						if cancelBtn.Clicked() {
							ctl.sectionEditorOpen = false
						}
						saveBtn := components.PrimaryTouchButton(c, submitLabel, strings.TrimSpace(ctl.sectionEditorName) == "")
						saveBtn.Grow(1).Basis(0)
						if saveBtn.Clicked() {
							rawName := ctl.sectionEditorName
							var err error
							var created config.RoomCustomSection
							if isRename {
								err = ctl.store.RenameRoomCustomSection(editID, rawName)
							} else {
								created, err = ctl.store.CreateRoomCustomSection(rawName, initRoom)
							}
							if err != nil {
								ctl.mu.Lock()
								switch {
								case errors.Is(err, state.ErrSectionNameEmpty):
									ctl.sectionEditorErr = i18n.T("rooms.org.err_name_empty")
								case errors.Is(err, state.ErrSectionNameDuplicate):
									ctl.sectionEditorErr = i18n.T("rooms.org.err_name_duplicate")
								case errors.Is(err, state.ErrSectionLimitReached):
									ctl.sectionEditorErr = i18n.T("rooms.org.err_limit_reached")
								default:
									ctl.sectionEditorErr = err.Error()
								}
								ctl.mu.Unlock()
								return
							}
							components.HapticSuccess()
							savedName := config.TruncateRoomSectionName(rawName)
							if !isRename && created.Name != "" {
								savedName = created.Name
							}
							ctl.mu.Lock()
							ctl.sectionEditorErr = ""
							ctl.sectionEditorName = ""
							ctl.sectionEditorInitRoom = ""
							ctl.sectionEditorOpen = false
							if isRename {
								ctl.inlineNotice = i18n.Tf("rooms.org.toast_section_renamed", map[string]any{"name": savedName})
							} else {
								ctl.inlineNotice = i18n.Tf("rooms.org.toast_section_created", map[string]any{"name": savedName})
							}
							ctl.mu.Unlock()
						}
					})
				})
			})
		})
	})
}

func (ctl *Controller) viewSectionActionSheet(c *ui.Context) {
	ctl.mu.Lock()
	sec := ctl.sectionActionTarget
	ctl.mu.Unlock()
	if sec.ID == "" {
		ctl.sectionActionOpen = false
		return
	}
	components.ActionSheet(c, &ctl.sectionActionOpen, mobile.ActionSheetOptions{
		Title:  sec.Name,
		Cancel: i18n.T("common.cancel"),
	}, mobile.Action{
		Label: i18n.T("rooms.org.rename_btn"),
		OnTap: func() {
			components.HapticLight()
			ctl.openRenameSectionSheet(sec)
		},
	}, mobile.Action{
		Label:       i18n.T("rooms.org.delete_btn"),
		Destructive: true,
		OnTap: func() {
			components.HapticLight()
			ctl.mu.Lock()
			ctl.sectionDeleteTarget = sec
			ctl.sectionDeleteConfirmOpen = true
			ctl.mu.Unlock()
		},
	})
}

func (ctl *Controller) viewSectionDeleteConfirmSheet(c *ui.Context) {
	ctl.mu.Lock()
	sec := ctl.sectionDeleteTarget
	ctl.mu.Unlock()
	if sec.ID == "" {
		ctl.sectionDeleteConfirmOpen = false
		return
	}
	components.ActionSheet(c, &ctl.sectionDeleteConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.Tf("rooms.org.delete_confirm_title", map[string]any{"name": sec.Name}),
		Message: i18n.T("rooms.org.delete_confirm_body"),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("rooms.org.delete_btn"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			if err := ctl.store.DeleteRoomCustomSection(sec.ID); err == nil {
				ctl.mu.Lock()
				ctl.inlineNotice = i18n.Tf("rooms.org.toast_section_deleted", map[string]any{"name": sec.Name})
				ctl.mu.Unlock()
			}
		},
	})
}

func (ctl *Controller) viewRoomActionSheet(c *ui.Context, snap state.Snapshot) {
	ctl.mu.Lock()
	target := ctl.roomActionTarget
	ctl.mu.Unlock()
	if target.Room.ID == "" {
		ctl.roomActionOpen = false
		return
	}

	rm := target.Room
	org := snap.RoomOrganization
	pinned := rm.PinnedAt != nil
	currentSecID := state.FindRoomCustomSectionID(org, rm.ID)

	idxInSection := -1
	for i, id := range target.SectionRoomIDs {
		if id == rm.ID {
			idxInSection = i
			break
		}
	}
	allowReorder := len(target.SectionRoomIDs) > 1 &&
		(org.SortMode == config.RoomSortModeManual || target.SectionKind == state.SectionKindPinned || target.SectionKind == state.SectionKindCustom)
	canMoveUp := allowReorder && idxInSection > 0
	canMoveDown := allowReorder && idxInSection >= 0 && idxInSection < len(target.SectionRoomIDs)-1

	var actions []mobile.Action
	if canMoveUp {
		actions = append(actions, mobile.Action{
			Label: i18n.T("rooms.org.move_up"),
			OnTap: func() {
				components.HapticLight()
				switched, err := ctl.store.MoveRoomInSection(state.MoveRoomParams{
					RoomID:                rm.ID,
					SectionKind:           target.SectionKind,
					CustomSectionID:       target.CustomSectionID,
					SectionRoomIDs:        target.SectionRoomIDs,
					AllVisibleUnpinnedIDs: target.AllVisibleUnpinnedIDs,
					Direction:             "up",
				})
				if err == nil && switched {
					ctl.mu.Lock()
					ctl.inlineNotice = i18n.T("rooms.org.toast_switched_manual")
					ctl.mu.Unlock()
				}
			},
		})
	}
	if canMoveDown {
		actions = append(actions, mobile.Action{
			Label: i18n.T("rooms.org.move_down"),
			OnTap: func() {
				components.HapticLight()
				switched, err := ctl.store.MoveRoomInSection(state.MoveRoomParams{
					RoomID:                rm.ID,
					SectionKind:           target.SectionKind,
					CustomSectionID:       target.CustomSectionID,
					SectionRoomIDs:        target.SectionRoomIDs,
					AllVisibleUnpinnedIDs: target.AllVisibleUnpinnedIDs,
					Direction:             "down",
				})
				if err == nil && switched {
					ctl.mu.Lock()
					ctl.inlineNotice = i18n.T("rooms.org.toast_switched_manual")
					ctl.mu.Unlock()
				}
			},
		})
	}

	pinLbl := i18n.T("rooms.action.pin")
	if pinned {
		pinLbl = i18n.T("rooms.action.unpin")
	}
	actions = append(actions, mobile.Action{
		Label: pinLbl,
		OnTap: func() {
			components.HapticLight()
			go func() { _ = ctl.store.ToggleRoomPin(context.Background(), rm.ID, !pinned) }()
		},
	})

	actions = append(actions, mobile.Action{
		Label: i18n.T("rooms.org.move_to_section"),
		OnTap: func() {
			components.HapticLight()
			ctl.mu.Lock()
			ctl.roomMoveSectionOpen = true
			ctl.mu.Unlock()
		},
	})

	if currentSecID != "" {
		actions = append(actions, mobile.Action{
			Label: i18n.T("rooms.org.remove_from_section"),
			OnTap: func() {
				components.HapticLight()
				if err := ctl.store.AssignRoomToCustomSection(rm.ID, ""); err == nil {
					ctl.mu.Lock()
					ctl.inlineNotice = i18n.T("rooms.org.toast_removed_section")
					ctl.inlineUndoRoomID = ""
					ctl.inlineUndoRoomName = ""
					ctl.mu.Unlock()
				}
			},
		})
	}

	if canManageRoomArchive(snap, &rm, nil) {
		isArchived := rm.ArchivedAt != nil
		lbl := i18n.T("rooms.action.archive")
		if isArchived {
			lbl = i18n.T("rooms.action.restore")
		}
		displayName := roomDisplayName(rm)
		actions = append(actions, mobile.Action{
			Label: lbl,
			OnTap: func() {
				components.HapticLight()
				ctl.setRoomArchiveAsync(rm.ID, displayName, !isArchived, false)
			},
		})
	}

	components.ActionSheet(c, &ctl.roomActionOpen, mobile.ActionSheetOptions{
		Title:  rm.Name,
		Cancel: i18n.T("common.cancel"),
	}, actions...)
}

func (ctl *Controller) viewRoomMoveSectionSheet(c *ui.Context, snap state.Snapshot) {
	ctl.mu.Lock()
	target := ctl.roomActionTarget
	ctl.mu.Unlock()
	if target.Room.ID == "" {
		ctl.roomMoveSectionOpen = false
		return
	}

	rm := target.Room
	org := snap.RoomOrganization
	currentSecID := state.FindRoomCustomSectionID(org, rm.ID)

	actions := make([]mobile.Action, 0, len(org.CustomSections)+2)
	for _, sec := range org.CustomSections {
		sec := sec
		lbl := sec.Name
		if sec.ID == currentSecID {
			lbl = "✓ " + lbl
		}
		actions = append(actions, mobile.Action{
			Label: lbl,
			OnTap: func() {
				components.HapticLight()
				if err := ctl.store.AssignRoomToCustomSection(rm.ID, sec.ID); err == nil {
					ctl.mu.Lock()
					ctl.inlineNotice = i18n.Tf("rooms.org.toast_moved_section", map[string]any{"name": sec.Name})
					ctl.mu.Unlock()
				}
			},
		})
	}

	if currentSecID != "" {
		actions = append(actions, mobile.Action{
			Label: i18n.T("rooms.org.remove_from_section"),
			OnTap: func() {
				components.HapticLight()
				if err := ctl.store.AssignRoomToCustomSection(rm.ID, ""); err == nil {
					ctl.mu.Lock()
					ctl.inlineNotice = i18n.T("rooms.org.toast_removed_section")
					ctl.inlineUndoRoomID = ""
					ctl.inlineUndoRoomName = ""
					ctl.mu.Unlock()
				}
			},
		})
	}

	actions = append(actions, mobile.Action{
		Label: i18n.T("rooms.org.new_section"),
		OnTap: func() {
			components.HapticLight()
			ctl.openCreateSectionSheet(rm.ID)
		},
	})

	components.ActionSheet(c, &ctl.roomMoveSectionOpen, mobile.ActionSheetOptions{
		Title:  i18n.Tf("rooms.org.move_sheet_title", map[string]any{"name": rm.Name}),
		Cancel: i18n.T("common.cancel"),
	}, actions...)
}
