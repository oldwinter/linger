package rooms

import (
	"context"
	"net/url"
	"strings"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func (ctl *Controller) openInspector(roomID string, snap state.Snapshot) {
	name := roomTitle(snap, roomID)
	desc := ""
	for _, rm := range snap.Rooms {
		if rm.ID == roomID && rm.Description != nil {
			desc = *rm.Description
		}
	}
	ctl.mu.Lock()
	if ctl.inspectorRoomID != roomID {
		ctl.inspCreatedShareURL = ""
		ctl.inspShareCopied = false
	}
	ctl.inspectorRoomID = roomID
	ctl.inspEditName = name
	ctl.inspEditDesc = desc
	ctl.inspError = ""
	ctl.inspDeleteRoomOpen = false
	ctl.inspRemoveMemberOpen = false
	ctl.inspRevokeShareOpen = false
	ctl.inspectorOpen = true
	ctl.mu.Unlock()
	ctl.refreshInspectorData(roomID)
}

func (ctl *Controller) refreshInspectorData(roomID string) {
	go func() {
		cl := ctl.store.Client()
		if cl == nil {
			return
		}
		ctx := context.Background()
		members, _ := cl.ListRoomMembers(ctx, roomID)
		pins, _ := cl.ListMessagePins(ctx, roomID)
		docs, _ := cl.ListRoomDocuments(ctx, roomID, 50, "")
		shares, _ := cl.ListRoomHistoryShares(ctx, roomID)
		var teamDoc *api.TeamMdDocument
		if td, err := cl.GetRoomTeamMd(ctx, roomID); err == nil {
			teamDoc = &td
		}
		ctl.mu.Lock()
		if ctl.inspectorRoomID == roomID {
			ctl.inspMembers = members.Items
			ctl.inspPins = pins
			ctl.inspDocs = docs.Items
			ctl.inspTeamMd = teamDoc
			ctl.inspShares = shares
		}
		ctl.mu.Unlock()
		ctl.store.Notify()
	}()
}

func (ctl *Controller) viewInspectorSheet(c *ui.Context, snap state.Snapshot) {
	t := c.Theme()
	mobile.Sheet(c, &ctl.inspectorOpen, mobile.SheetOptions{
		Detents: []float32{0.55, 0.92},
		Label:   i18n.T("rooms.title.inspector"),
	}, func() {
		ctl.mu.Lock()
		tab := ctl.inspectorTab
		roomID := ctl.inspectorRoomID
		members := append([]api.RoomMember(nil), ctl.inspMembers...)
		pins := append([]api.Message(nil), ctl.inspPins...)
		docs := append([]api.Document(nil), ctl.inspDocs...)
		teamMd := ctl.inspTeamMd
		shares := append([]api.RoomHistoryShare(nil), ctl.inspShares...)
		createdShareURL := ctl.inspCreatedShareURL
		shareCopied := ctl.inspShareCopied
		busy := ctl.inspBusy
		inspErr := ctl.inspError
		ctl.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(8, 16, 20, 16).Gap(8).Children(func() {
				ui.Text(c, i18n.T("rooms.title.inspector")).FontSize(18).Bold().TextColor(t.Text)
				if components.SegmentedControl(c, &tab,
					i18n.T("inspector.tab.settings"),
					i18n.T("inspector.tab.members"),
					i18n.T("inspector.tab.pins_docs"),
					i18n.T("inspector.tab.team_md"),
				) {
					ctl.mu.Lock()
					ctl.inspectorTab = tab
					ctl.inspError = ""
					ctl.mu.Unlock()
				}
				if inspErr != "" {
					components.ErrorInline(c, inspErr, nil)
				}

				switch tab {
				case 0:
					roomItem := findRoomByID(snap, roomID)
					isArchived := roomItem != nil && roomItem.ArchivedAt != nil
					canArchive := canManageRoomArchive(snap, roomItem, members)
					displayName := roomTitle(snap, roomID)
					if roomItem != nil {
						displayName = roomDisplayName(*roomItem)
					}
					components.FormField(c, i18n.T("inspector.name_label"), i18n.T("inspector.name_label"), &ctl.inspEditName, false)
					components.FormField(c, i18n.T("inspector.desc_label"), i18n.T("inspector.desc_label"), &ctl.inspEditDesc, false)
					saveBtn := components.PrimaryTouchButton(c, i18n.T("inspector.save_btn"), busy || strings.TrimSpace(ctl.inspEditName) == "")
					saveBtn.FillWidth()
					if saveBtn.Clicked() {
						name := strings.TrimSpace(ctl.inspEditName)
						desc := strings.TrimSpace(ctl.inspEditDesc)
						ctl.mu.Lock()
						ctl.inspBusy = true
						ctl.inspError = ""
						ctl.mu.Unlock()
						ctl.store.Notify()
						go func() {
							defer func() {
								ctl.mu.Lock()
								ctl.inspBusy = false
								ctl.mu.Unlock()
								ctl.store.Notify()
							}()
							cl := ctl.store.Client()
							if cl == nil {
								msg := i18n.T("state.err.not_connected")
								ctl.mu.Lock()
								ctl.inspError = msg
								ctl.mu.Unlock()
								ctl.store.SetTransientError(msg)
								return
							}
							if _, err := cl.UpdateRoom(context.Background(), roomID, &name, &desc); err != nil {
								msg := api.PresentError(err)
								ctl.mu.Lock()
								ctl.inspError = msg
								ctl.mu.Unlock()
								ctl.store.SetTransientError(msg)
								return
							}
							_ = ctl.store.RefreshActiveHost(context.Background())
						}()
					}
					if canArchive {
						secHint := i18n.T("inspector.archive_hint")
						if isArchived {
							secHint = i18n.T("inspector.archived_hint")
						}
						ui.Column(c.Key("insp_lifecycle_block")).FillWidth().Gap(4).Children(func() {
							ui.Row(c).FillWidth().Gap(8).AlignItems(ui.Center).Children(func() {
								var archBtn ui.Element
								if isArchived {
									archBtn = components.PrimaryTouchButton(c, i18n.T("inspector.restore_btn"), busy)
								} else {
									archBtn = components.SecondaryTouchButton(c, i18n.T("inspector.archive_btn"), busy)
								}
								archBtn.Grow(1).Basis(0)
								if archBtn.Clicked() {
									components.HapticLight()
									ctl.setRoomArchiveAsync(roomID, displayName, !isArchived, false)
								}
								delBtn := components.DangerTouchButton(c, i18n.T("inspector.delete_btn"), busy)
								delBtn.Grow(1).Basis(0)
								if delBtn.Clicked() {
									components.HapticLight()
									ctl.mu.Lock()
									ctl.inspDeleteRoomName = displayName
									ctl.inspDeleteRoomOpen = true
									ctl.mu.Unlock()
								}
							})
							ui.Text(c, secHint).FontSize(11).LineHeight(1.25).TextColor(t.TextMuted).MaxLines(2)
						})
					} else {
						delBtn := components.DangerTouchButton(c, i18n.T("inspector.delete_btn"), busy)
						delBtn.FillWidth()
						if delBtn.Clicked() {
							components.HapticLight()
							ctl.mu.Lock()
							ctl.inspDeleteRoomName = displayName
							ctl.inspDeleteRoomOpen = true
							ctl.mu.Unlock()
						}
					}

				case 1:
					components.SectionCard(c, i18n.Tf("inspector.members_title", map[string]any{"count": len(members)}), "", nil, func() {
						for idx, m := range members {
							m := m
							if idx > 0 {
								components.InsetDivider(c, 42)
							}
							ui.Row(c.Key(m.Actor.ID)).FillWidth().MinHeight(46).AlignItems(ui.Center).Gap(10).Children(func() {
								components.AvatarBadge(c, m.Actor.DisplayName, 32)
								ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
									ui.Text(c, m.Actor.DisplayName).FontSize(14).FontWeight(600).TextColor(t.Text)
									ui.Text(c, i18n.ActorRoleLabel(m.Actor.Kind)+" · "+i18n.ActorRoleLabel(m.Role)).FontSize(11.5).TextColor(t.TextMuted)
								})
								if m.Role != "owner" {
									rmBtn := components.DangerTouchButton(c, i18n.T("common.remove"), busy)
									rmBtn.MinHeight(theme.TouchTarget)
									if rmBtn.Clicked() {
										components.HapticLight()
										ctl.mu.Lock()
										ctl.inspRemoveMemberTarget = m
										ctl.inspRemoveMemberOpen = true
										ctl.mu.Unlock()
									}
								}
							})
						}
					})
					// Quick-add from tenant actors not yet in room
					inRoom := map[string]bool{}
					for _, m := range members {
						inRoom[m.Actor.ID] = true
					}
					var candidates []api.Actor
					for _, act := range snap.Actors {
						if !inRoom[act.ID] {
							candidates = append(candidates, act)
						}
					}
					if len(candidates) > 0 {
						components.SectionCard(c, i18n.T("inspector.add_member_title"), "", nil, func() {
							for idx, act := range candidates {
								act := act
								if idx > 0 {
									components.InsetDivider(c, 0)
								}
								ui.Row(c.Key("add_" + act.ID)).FillWidth().MinHeight(44).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
									ui.Text(c, act.DisplayName+" ("+i18n.ActorRoleLabel(act.Kind)+")").FontSize(13.5).TextColor(t.Text)
									addBtn := components.CompactSecondaryButton(c, i18n.T("common.add"), nil, busy)
									if addBtn.Clicked() {
										ctl.mu.Lock()
										ctl.inspError = ""
										ctl.mu.Unlock()
										go func() {
											cl := ctl.store.Client()
											if cl == nil {
												msg := i18n.T("state.err.not_connected")
												ctl.mu.Lock()
												ctl.inspError = msg
												ctl.mu.Unlock()
												ctl.store.SetTransientError(msg)
												ctl.store.Notify()
												return
											}
											if _, err := cl.PutRoomMember(context.Background(), roomID, act.ID, "member"); err != nil {
												msg := api.PresentError(err)
												ctl.mu.Lock()
												ctl.inspError = msg
												ctl.mu.Unlock()
												ctl.store.SetTransientError(msg)
												ctl.store.Notify()
												return
											}
											ctl.refreshInspectorData(roomID)
										}()
									}
								})
							}
						})
					}

				case 2:
					if ctl.nav.OnOpenPinnedCards != nil {
						pwCount := len(snap.PinnedWidgets)
						wallLbl := i18n.T("pinned.open_wall_btn")
						if pwCount > 0 {
							wallLbl = i18n.Tf("pinned.open_wall_count", map[string]any{"count": pwCount})
						}
						openWallBtn := components.CompactSecondaryButton(c, wallLbl, theme.IconPin, false)
						if openWallBtn.Clicked() {
							ctl.inspectorOpen = false
							ctl.nav.OnOpenPinnedCards("")
						}
					}
					components.SectionCard(c, i18n.Tf("inspector.pins_title", map[string]any{"count": len(pins)}), "", nil, func() {
						if len(pins) == 0 {
							ui.Text(c, i18n.T("inspector.pins_empty")).FontSize(13).TextColor(t.TextMuted)
							return
						}
						for idx, p := range pins {
							p := p
							if idx > 0 {
								components.InsetDivider(c, 0)
							}
							pinRow := ui.Row(c.Key(p.ID)).FillWidth().MinHeight(theme.TouchTarget).Padding(8, 6).Radius(8).
								AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).
								Role(ui.RoleButton).Label(i18n.Tf("inspector.jump_pin_a11y", map[string]any{"author": p.Author.DisplayName}))
							if pinRow.Pressed() {
								pinRow.Background(t.SurfacePressed)
							}
							pinRow.Children(func() {
								ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
									ui.Text(c, p.Author.DisplayName).FontSize(12).FontWeight(600).TextColor(t.TextMuted).MaxLines(1)
									ui.Text(c, p.RawMessage).FontSize(13).TextColor(t.Text).MaxLines(2)
								})
								theme.IconBox(c, 15, theme.Extra(t).TextSubtle, theme.IconChevronRight)
							})
							if pinRow.Clicked() {
								components.HapticLight()
								cp := p
								ctl.mu.Lock()
								if ctl.focusedPinByRoom == nil {
									ctl.focusedPinByRoom = map[string]*api.Message{}
								}
								ctl.focusedPinByRoom[roomID] = &cp
								ctl.inspectorOpen = false
								ctl.mu.Unlock()
								ctl.store.Notify()
							}
						}
					})
					components.SectionCard(c, i18n.Tf("inspector.docs_title", map[string]any{"count": len(docs)}), "", nil, func() {
						if len(docs) == 0 {
							ui.Text(c, i18n.T("inspector.docs_empty")).FontSize(13).TextColor(t.TextMuted)
							return
						}
						for idx, d := range docs {
							d := d
							if idx > 0 {
								components.InsetDivider(c, 0)
							}
							docRow := ui.Row(c.Key(d.ID)).FillWidth().MinHeight(theme.TouchTarget).Padding(8, 6).Radius(8).
								Justify(ui.SpaceBetween).AlignItems(ui.Center).Gap(8).
								Role(ui.RoleButton).Label(i18n.Tf("inspector.open_doc_a11y", map[string]any{"title": d.Title}))
							if docRow.Pressed() {
								docRow.Background(t.SurfacePressed)
							}
							docRow.Children(func() {
								ui.Text(c, d.Title).FontSize(13).FontWeight(500).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
								ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(func() {
									components.StatusPill(c, i18n.DocKindLabel(d.Format), components.ToneNeutral)
									theme.IconBox(c, 15, theme.Extra(t).TextSubtle, theme.IconChevronRight)
								})
							})
							if docRow.Clicked() {
								components.HapticLight()
								ctl.mu.Lock()
								ctl.inspectorOpen = false
								ctl.mu.Unlock()
								if ctl.nav.OnOpenDocument != nil {
									ctl.nav.OnOpenDocument(d.ID)
								}
							}
						}
					})
					var roomRoutines []api.Routine
					for _, rt := range snap.Routines {
						if rt.RoomID == roomID {
							roomRoutines = append(roomRoutines, rt)
						}
					}
					components.SectionCard(c, i18n.Tf("inspector.routines_title", map[string]any{"count": len(roomRoutines)}), "", nil, func() {
						if rm := findRoomByID(snap, roomID); rm != nil && rm.ArchivedAt != nil {
							components.StatusBanner(c, components.ToneNeutral, i18n.T("inspector.routines_archived_notice"), "", nil)
						}
						if len(roomRoutines) == 0 {
							ui.Text(c, i18n.T("inspector.routines_empty")).FontSize(13).TextColor(t.TextMuted)
							return
						}
						for idx, rt := range roomRoutines {
							rt := rt
							if idx > 0 {
								components.InsetDivider(c, 0)
							}
							rtRow := ui.Row(c.Key(rt.ID)).FillWidth().MinHeight(theme.TouchTarget).Padding(8, 6).Radius(8).
								Justify(ui.SpaceBetween).AlignItems(ui.Center).Gap(8).
								Role(ui.RoleButton).Label(i18n.Tf("inspector.open_routine_a11y", map[string]any{"name": rt.Name}))
							if rtRow.Pressed() {
								rtRow.Background(t.SurfacePressed)
							}
							rtRow.Children(func() {
								ui.Text(c, rt.Name).FontSize(13).FontWeight(500).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
								ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(func() {
									if rt.Enabled {
										components.StatusDotPill(c, i18n.T("common.enabled"), components.ToneSuccess)
									} else {
										components.StatusDotPill(c, i18n.T("common.paused"), components.ToneNeutral)
									}
									theme.IconBox(c, 15, theme.Extra(t).TextSubtle, theme.IconChevronRight)
								})
							})
							if rtRow.Clicked() {
								components.HapticLight()
								ctl.mu.Lock()
								ctl.inspectorOpen = false
								ctl.mu.Unlock()
								if ctl.nav.OnOpenRoutine != nil {
									ctl.nav.OnOpenRoutine(rt.ID, roomID)
								}
							}
						}
					})

				case 3:
					if createdShareURL != "" {
						ex := theme.Extra(t)
						ui.Column(c.Key("created_share_card")).FillWidth().Padding(12, 14).Radius(16).
							Background(ex.OKTint).Gap(8).Children(func() {
							ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
								ui.Text(c, i18n.T("inspector.share_created_title")).FontSize(13).FontWeight(600).TextColor(t.Success)
								dismissBtn := components.CompactSecondaryButton(c, i18n.T("common.dismiss"), nil, false)
								if dismissBtn.Clicked() {
									ctl.mu.Lock()
									ctl.inspCreatedShareURL = ""
									ctl.inspShareCopied = false
									ctl.mu.Unlock()
								}
							})
							ui.Text(c, createdShareURL).Font("monospace").FontSize(11.5).LineHeight(1.35).TextColor(t.Text).MaxLines(3)
							copyLbl := i18n.T("inspector.copy_share_link")
							if shareCopied {
								copyLbl = i18n.T("inspector.share_link_copied")
							}
							copyBtn := components.PrimaryTouchButton(c, copyLbl, false)
							copyBtn.FillWidth()
							if copyBtn.Clicked() {
								components.HapticSuccess()
								ctl.mu.Lock()
								copyFn := ctl.copyText
								ctl.inspShareCopied = true
								ctl.mu.Unlock()
								if copyFn != nil {
									copyFn(createdShareURL)
								} else {
									go func(u string) { mygo.Clipboard.WriteText(u) }(createdShareURL)
								}
								ctl.store.SetStatusMessage(i18n.T("inspector.share_link_copied"))
							}
						})
					}
					components.SectionCard(c, i18n.T("inspector.charter_title"), "", nil, func() {
						if teamMd == nil {
							ui.Text(c, i18n.T("inspector.charter_empty")).FontSize(13).TextColor(t.TextMuted)
						} else {
							ui.Text(c, i18n.Tf("inspector.charter_meta", map[string]any{"pattern": teamMd.CollaboratePattern, "goal": teamMd.TaskGoal})).FontSize(12).TextColor(t.TextMuted)
							markdown.View(c, teamMd.RawMarkdown, &markdown.Options{WrapCode: true})
						}
					})
					components.SectionCard(c, i18n.Tf("inspector.shares_title", map[string]any{"count": len(shares)}), "", func() {
						btn := components.SecondaryTouchButton(c, i18n.T("inspector.create_share"), busy)
						if btn.Clicked() {
							ctl.mu.Lock()
							ctl.inspError = ""
							ctl.mu.Unlock()
							go func() {
								cl := ctl.store.Client()
								if cl == nil {
									msg := i18n.T("state.err.not_connected")
									ctl.mu.Lock()
									ctl.inspError = msg
									ctl.mu.Unlock()
									ctl.store.SetTransientError(msg)
									ctl.store.Notify()
									return
								}
								sh, err := cl.CreateRoomHistoryShare(context.Background(), roomID, "")
								if err != nil {
									msg := api.PresentError(err)
									ctl.mu.Lock()
									ctl.inspError = msg
									ctl.mu.Unlock()
									ctl.store.SetTransientError(msg)
									ctl.store.Notify()
									return
								}
								shareLink := buildRoomHistoryShareURL(cl.BaseURL(), sh)
								ctl.mu.Lock()
								if ctl.inspectorRoomID == roomID && shareLink != "" {
									ctl.inspCreatedShareURL = shareLink
									ctl.inspShareCopied = false
								}
								ctl.mu.Unlock()
								ctl.store.Notify()
								ctl.refreshInspectorData(roomID)
							}()
						}
					}, func() {
						if len(shares) == 0 {
							ui.Text(c, i18n.T("inspector.shares_empty")).FontSize(13).TextColor(t.TextMuted)
						}
						for _, sh := range shares {
							sh := sh
							label := sh.RoomName
							if label == "" {
								label = sh.ID
							}
							if sh.Revoked {
								label += " (" + i18n.T("status.revoked") + ")"
							}
							ui.Row(c.Key(sh.ID)).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
								ui.Text(c, i18n.Tf("inspector.share_row", map[string]any{"title": label, "count": sh.MessageCount})).FontSize(13).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
								revBtn := components.DangerTouchButton(c, i18n.T("inspector.revoke"), sh.Revoked || busy)
								if revBtn.Clicked() {
									components.HapticLight()
									ctl.mu.Lock()
									ctl.inspRevokeShareTarget = sh
									ctl.inspRevokeShareOpen = true
									ctl.mu.Unlock()
								}
							})
						}
					})
				}
			})
		})
	})

	ctl.viewInspectorConfirmSheets(c, snap)
}

func buildRoomHistoryShareURL(baseURL string, share api.RoomHistoryShare) string {
	token := ""
	if share.Token != nil {
		token = strings.TrimSpace(*share.Token)
	}
	if token == "" {
		return ""
	}
	base := strings.TrimSpace(baseURL)
	if base != "" {
		if u, err := url.Parse(base); err == nil && u.Scheme != "" && u.Host != "" {
			u.Path = "/shared-room-history"
			u.RawQuery = ""
			u.Fragment = token
			return u.String()
		}
	}
	return "/shared-room-history#" + token
}

func (ctl *Controller) viewInspectorConfirmSheets(c *ui.Context, snap state.Snapshot) {
	ctl.mu.Lock()
	roomID := ctl.inspectorRoomID
	delRoomName := ctl.inspDeleteRoomName
	members := append([]api.RoomMember(nil), ctl.inspMembers...)
	rmMember := ctl.inspRemoveMemberTarget
	revShare := ctl.inspRevokeShareTarget
	ctl.mu.Unlock()

	if delRoomName == "" {
		delRoomName = roomID
	}
	roomItem := findRoomByID(snap, roomID)
	canArchiveInstead := roomItem != nil && roomItem.ArchivedAt == nil && canManageRoomArchive(snap, roomItem, members)
	var deleteActions []mobile.Action
	if canArchiveInstead {
		deleteActions = append(deleteActions, mobile.Action{
			Label: i18n.T("inspector.archive_instead_btn"),
			OnTap: func() {
				components.HapticLight()
				ctl.setRoomArchiveAsync(roomID, delRoomName, true, true)
			},
		})
	}
	deleteActions = append(deleteActions, mobile.Action{
		Label:       i18n.T("inspector.delete_btn"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			ctl.deleteRoomAsync(roomID)
		},
	})
	components.ActionSheet(c, &ctl.inspDeleteRoomOpen, mobile.ActionSheetOptions{
		Title:   i18n.Tf("inspector.delete_title", map[string]any{"name": delRoomName}),
		Message: i18n.T("inspector.delete_body"),
		Cancel:  i18n.T("common.cancel"),
	}, deleteActions...)

	memberName := rmMember.Actor.DisplayName
	if memberName == "" {
		memberName = rmMember.Actor.ID
	}
	components.ActionSheet(c, &ctl.inspRemoveMemberOpen, mobile.ActionSheetOptions{
		Title:   i18n.Tf("inspector.remove_member_title", map[string]any{"name": memberName}),
		Message: i18n.Tf("inspector.remove_member_body", map[string]any{"name": memberName}),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("inspector.remove_member_confirm"),
		Destructive: true,
		OnTap: func() {
			if rmMember.Actor.ID == "" {
				return
			}
			components.HapticWarning()
			ctl.removeRoomMemberAsync(roomID, rmMember.Actor.ID)
		},
	})

	shareTitle := revShare.RoomName
	if shareTitle == "" {
		shareTitle = revShare.ID
	}
	components.ActionSheet(c, &ctl.inspRevokeShareOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("inspector.revoke_share_title"),
		Message: i18n.Tf("inspector.revoke_share_body", map[string]any{"title": shareTitle}),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("inspector.revoke_share_confirm"),
		Destructive: true,
		OnTap: func() {
			if revShare.ID == "" {
				return
			}
			components.HapticWarning()
			ctl.revokeRoomShareAsync(roomID, revShare.ID)
		},
	})
}

func (ctl *Controller) deleteRoomAsync(roomID string) {
	ctl.mu.Lock()
	ctl.inspBusy = true
	ctl.inspError = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		cl := ctl.store.Client()
		if cl == nil {
			msg := i18n.T("state.err.not_connected")
			ctl.mu.Lock()
			ctl.inspBusy = false
			ctl.inspError = msg
			ctl.mu.Unlock()
			ctl.store.SetTransientError(msg)
			ctl.store.Notify()
			return
		}
		if err := cl.DeleteRoom(context.Background(), roomID); err != nil {
			msg := api.PresentError(err)
			ctl.mu.Lock()
			ctl.inspBusy = false
			ctl.inspError = msg
			ctl.mu.Unlock()
			ctl.store.SetTransientError(msg)
			ctl.store.Notify()
			return
		}
		_ = ctl.store.RefreshActiveHost(context.Background())
		ctl.store.EnqueueUI(func() {
			ctl.mu.Lock()
			ctl.inspBusy = false
			ctl.inspError = ""
			ctl.inspectorOpen = false
			ctl.mu.Unlock()
			ctl.store.Routers[state.TabRooms].Replace("/rooms")
		})
	}()
}

func (ctl *Controller) removeRoomMemberAsync(roomID, actorID string) {
	ctl.mu.Lock()
	ctl.inspBusy = true
	ctl.inspError = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		defer func() {
			ctl.mu.Lock()
			ctl.inspBusy = false
			ctl.mu.Unlock()
			ctl.store.Notify()
		}()
		cl := ctl.store.Client()
		if cl == nil {
			msg := i18n.T("state.err.not_connected")
			ctl.mu.Lock()
			ctl.inspError = msg
			ctl.mu.Unlock()
			ctl.store.SetTransientError(msg)
			return
		}
		if err := cl.DeleteRoomMember(context.Background(), roomID, actorID); err != nil {
			msg := api.PresentError(err)
			ctl.mu.Lock()
			ctl.inspError = msg
			ctl.mu.Unlock()
			ctl.store.SetTransientError(msg)
			return
		}
		ctl.refreshInspectorData(roomID)
	}()
}

func (ctl *Controller) revokeRoomShareAsync(roomID, shareID string) {
	ctl.mu.Lock()
	ctl.inspBusy = true
	ctl.inspError = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		defer func() {
			ctl.mu.Lock()
			ctl.inspBusy = false
			ctl.mu.Unlock()
			ctl.store.Notify()
		}()
		cl := ctl.store.Client()
		if cl == nil {
			msg := i18n.T("state.err.not_connected")
			ctl.mu.Lock()
			ctl.inspError = msg
			ctl.mu.Unlock()
			ctl.store.SetTransientError(msg)
			return
		}
		if err := cl.RevokeRoomHistoryShare(context.Background(), roomID, shareID); err != nil {
			msg := api.PresentError(err)
			ctl.mu.Lock()
			ctl.inspError = msg
			ctl.mu.Unlock()
			ctl.store.SetTransientError(msg)
			return
		}
		ctl.refreshInspectorData(roomID)
	}()
}
