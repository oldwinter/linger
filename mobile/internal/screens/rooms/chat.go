package rooms

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/imagepicker"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/egoist/mygo/ui/netimage"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func (ctl *Controller) viewChat(c *ui.Context, snap state.Snapshot, roomID, parentRoomID string, isThread bool) {
	ctl.viewChatPane(c, snap, roomID, parentRoomID, isThread, false)
}

func (ctl *Controller) viewChatPane(c *ui.Context, snap state.Snapshot, roomID, parentRoomID string, isThread, inSplitPane bool) {
	ctl.syncJuryClientChanged()
	t := c.Theme()
	ex := theme.Extra(t)
	msgs, hasMore := ctl.store.RoomMessages(roomID)
	runs := ctl.store.RoomRunStatuses(roomID)

	myActorID := ""
	if snap.Identity != nil && len(snap.Identity.Actors) > 0 {
		myActorID = snap.Identity.Actors[0].ID
	}

	ctl.mu.Lock()
	searchOpen := ctl.chatSearchOpen[roomID]
	searchPtr := ctl.chatSearchQuery[roomID]
	if searchPtr == nil {
		empty := ""
		searchPtr = &empty
		ctl.chatSearchQuery[roomID] = searchPtr
	}
	ctl.mu.Unlock()

	visibleMsgs := msgs
	searchNeedle := ""
	if searchOpen {
		searchNeedle = strings.ToLower(strings.TrimSpace(*searchPtr))
	}
	if searchNeedle != "" {
		filteredMsgs := make([]api.Message, 0, len(msgs))
		for _, m := range msgs {
			if m.MessageKind == "agent_runtime" {
				continue
			}
			hay := strings.ToLower(m.RawMessage + " " + m.Author.DisplayName)
			if m.CardTitle != nil {
				hay += " " + strings.ToLower(*m.CardTitle)
			}
			if strings.Contains(hay, searchNeedle) {
				filteredMsgs = append(filteredMsgs, m)
			}
		}
		visibleMsgs = filteredMsgs
	}

	targetRoomID := roomID
	if isThread && parentRoomID != "" {
		targetRoomID = parentRoomID
	}
	targetRoom := findRoomByID(snap, targetRoomID)
	roomArchived := targetRoom != nil && targetRoom.ArchivedAt != nil
	if !roomArchived {
		if cur := findRoomByID(snap, roomID); cur != nil && cur.ArchivedAt != nil {
			roomArchived = true
			if targetRoom == nil {
				targetRoom = cur
			}
		}
	}

	ui.Column(c).Fill().Children(func() {
		// On phones, Room title + Search + Room info (i) live directly in the Shell top bar,
		// reclaiming ~48pt of vertical reading space. Keep a slim header only for Threads or
		// the unfolded split-pane detail column where Shell's top bar shows "Rooms".
		if isThread {
			ui.Row(c).FillWidth().Padding(6, 16).Gap(8).Background(t.Background).AlignItems(ui.Center).
				Justify(ui.SpaceBetween).BorderWidth(0, 0, 0.5, 0).BorderColor(ex.Divider).Children(func() {
				ui.Text(c, i18n.Tf("chat.thread_in", map[string]any{"name": roomTitle(snap, parentRoomID)})).FontSize(12.5).FontWeight(600).TextColor(t.TextMuted).MaxLines(1).Grow(1).Basis(0)
				if roomArchived {
					components.StatusPill(c, i18n.T("rooms.archived_badge"), components.ToneNeutral)
				}
			})
		} else if inSplitPane {
			ui.Row(c).FillWidth().Padding(4, 14).Gap(6).Background(t.Background).AlignItems(ui.Center).
				Justify(ui.SpaceBetween).BorderWidth(0, 0, 0.5, 0).BorderColor(ex.Divider).Children(func() {
				ui.Text(c, roomTitle(snap, roomID)).FontSize(16).FontWeight(700).LetterSpacing(-0.2).TextColor(t.Text).MaxLines(1).Grow(1).Basis(0)
				if roomArchived {
					components.StatusPill(c, i18n.T("rooms.archived_badge"), components.ToneNeutral)
				}
				searchBtn := components.CompactIconButton(c, i18n.T("chat.search_a11y"), theme.IconSearch, false)
				if searchBtn.Clicked() {
					components.HapticLight()
					ctl.ToggleChatSearch(roomID)
				}
				infoBtn := components.CompactIconButton(c, i18n.T("rooms.title.inspector"), theme.IconInfo, false)
				if infoBtn.Clicked() {
					components.HapticLight()
					ctl.openInspector(roomID, snap)
				}
			})
		}

		// Inline in-room message search bar when toggled from the top bar or split-pane header.
		if searchOpen {
			ui.Row(c).FillWidth().Padding(6, 14).Gap(6).Background(t.Background).AlignItems(ui.Center).
				BorderWidth(0, 0, 0.5, 0).BorderColor(ex.Divider).Children(func() {
				ui.SearchField(c.Key("chat_search_"+roomID), searchPtr).Grow(1).Basis(0).MinHeight(40).Radius(999).
					Placeholder(i18n.T("chat.search_placeholder")).
					Label(i18n.T("chat.search_a11y"))
				if searchNeedle != "" {
					ui.Text(c, i18n.Tf("chat.search_count", map[string]any{"count": len(visibleMsgs)})).
						FontSize(11.5).FontWeight(600).TextColor(ex.TextSubtle).NoWrap().Shrink(0)
				}
				closeBtn := components.CompactIconButton(c, i18n.T("common.close"), theme.IconClose, false)
				if closeBtn.Clicked() {
					components.HapticLight()
					ctl.ToggleChatSearch(roomID)
				}
			})
		}

		// Live Agent Run activity banner inside Room Chat — tapping opens Live Run Watch!
		for _, run := range runs {
			if run.Status != "active" && run.Status != "aborted" {
				continue
			}
			run := run
			tone := components.ToneInfo
			msg := i18n.Tf("chat.working_banner", map[string]any{"actor": run.Agent.DisplayName, "elapsed": formatElapsed(run.CreatedAt)})
			actionLbl := i18n.T("chat.watch_live")
			if run.Status == "aborted" {
				tone = components.ToneWarning
				msg = i18n.Tf("chat.stopped_banner", map[string]any{"actor": run.Agent.DisplayName})
				actionLbl = i18n.T("chat.view_run")
			}
			ui.Box(c.Key("run_banner_"+run.RunID)).FillWidth().Padding(6, 12, 0, 12).Children(func() {
				components.StatusBanner(c, tone, msg, actionLbl, func() {
					ctl.OpenRunWatch(roomID, run.RunID)
				})
			})
		}

		// Background Task activity banner mirroring Rooms list badges inside the chat view.
		if bgTasks := snap.RunningTasksForRoom(roomID); len(bgTasks) > 0 {
			banner := resolveChatBackgroundTaskBanner(bgTasks)
			actionLbl := ""
			var onAction func()
			if banner.targetWorkItemID != "" && banner.actionLabelKey != "" && ctl.nav.OnOpenWorkItem != nil {
				targetWorkItemID := banner.targetWorkItemID
				actionLbl = i18n.T(banner.actionLabelKey)
				onAction = func() {
					components.HapticLight()
					ctl.nav.OnOpenWorkItem(targetWorkItemID)
				}
			}
			ui.Box(c.Key("bg_tasks_banner_"+roomID)).FillWidth().Padding(6, 12, 0, 12).Children(func() {
				components.StatusBanner(c, banner.tone, banner.message, actionLbl, onAction)
			})
		}

		// Optional focused pinned message banner (when jumped from Room Inspector > Pins)
		// or deep-link focused message banner (when opened via lingerx://room/<id>?message=<msgId>).
		ctl.mu.Lock()
		focusedPin := ctl.focusedPinByRoom[roomID]
		focusedMsgID := ctl.focusedMessageIDByRoom[roomID]
		ctl.mu.Unlock()
		if focusedPin != nil {
			ui.Box(c.Key("focused_pin_"+focusedPin.ID)).FillWidth().Padding(6, 12, 0, 12).Children(func() {
				components.StatusBanner(c, components.ToneInfo,
					i18n.Tf("chat.pinned_focus_banner", map[string]any{
						"author":  focusedPin.Author.DisplayName,
						"message": focusedPin.RawMessage,
					}),
					i18n.T("common.dismiss"), func() {
						ctl.mu.Lock()
						delete(ctl.focusedPinByRoom, roomID)
						ctl.mu.Unlock()
						ctl.store.Notify()
					})
			})
		} else if focusedMsgID != "" {
			var focusedMsg *api.Message
			for i := range msgs {
				if msgs[i].ID == focusedMsgID {
					focusedMsg = &msgs[i]
					break
				}
			}
			bannerText := i18n.Tf("chat.message_focus_loading", map[string]any{"id": focusedMsgID})
			if focusedMsg != nil {
				preview := strings.TrimSpace(focusedMsg.RawMessage)
				if preview == "" && focusedMsg.CardTitle != nil {
					preview = strings.TrimSpace(*focusedMsg.CardTitle)
				}
				if preview == "" {
					preview = focusedMsgID
				}
				bannerText = i18n.Tf("chat.message_focus_banner", map[string]any{
					"author":  focusedMsg.Author.DisplayName,
					"message": preview,
				})
			}
			ui.Box(c.Key("focused_msg_"+focusedMsgID)).FillWidth().Padding(6, 12, 0, 12).Children(func() {
				components.StatusBanner(c, components.ToneInfo, bannerText, i18n.T("common.dismiss"), func() {
					ctl.mu.Lock()
					delete(ctl.focusedMessageIDByRoom, roomID)
					ctl.mu.Unlock()
					ctl.store.Notify()
				})
			})
		}

		// Offline / transient error banner (skip duplicate offline banner when Shell renders global banner).
		if snap.OfflineViewingCache && !ctl.nav.ShellHandlesOfflineBanner {
			ui.Box(c).FillWidth().Padding(6, 12, 0, 12).Children(func() {
				actionLbl := ""
				var onAction func()
				if ctl.nav.OnOpenEdgeAssistant != nil {
					actionLbl = i18n.T("edge.assist.open_btn")
					onAction = ctl.nav.OnOpenEdgeAssistant
				}
				components.StatusBanner(c, components.ToneWarning, i18n.T("chat.offline_cached"), actionLbl, onAction)
			})
		} else if !snap.OfflineViewingCache && snap.TransientError != "" {
			ui.Box(c).FillWidth().Padding(6, 12, 0, 12).Children(func() {
				components.StatusBanner(c, components.ToneDanger, snap.TransientError, i18n.T("common.dismiss"), func() {
					ctl.store.ClearTransientError()
				})
			})
		}

		// Scrollable Message Timeline
		scrollState := ctl.chatScrollState(roomID)
		if ctl.consumeScrollToBottom(roomID) {
			scrollState.Y = math.MaxFloat32
		}
		ui.Scroll(c).TrackScroll(scrollState).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 18, 16).Gap(14).Children(func() {
				if hasMore && searchNeedle == "" {
					olderBtn := components.SecondaryTouchButton(c, i18n.T("chat.load_older"), false)
					olderBtn.FillWidth()
					if olderBtn.Clicked() {
						go func() { _ = ctl.store.LoadRoomMessages(context.Background(), roomID, true) }()
					}
				}
				if len(visibleMsgs) == 0 {
					if searchNeedle != "" {
						components.EmptyState(c, theme.IconSearch, i18n.T("chat.search_empty"),
							i18n.T("chat.search_placeholder"), i18n.T("common.clear"), func() {
								*searchPtr = ""
							})
					} else {
						components.EmptyState(c, theme.IconRooms, i18n.T("chat.empty_title"),
							i18n.T("chat.empty_body"), "", nil)
					}
				}
				for _, m := range visibleMsgs {
					m := m
					if m.MessageKind == "agent_runtime" {
						continue
					}
					ctl.viewMessageRow(c, snap, roomID, m, m.Author.ID == myActorID, isThread, focusedMsgID != "" && m.ID == focusedMsgID)
				}
			})
		})

		// Mobile IME-safe Composer docked cleanly above software keyboard, or read-only banner while archived.
		if roomArchived && targetRoom != nil {
			ctl.viewArchivedComposerBanner(c, snap, *targetRoom)
		} else {
			ctl.viewComposer(c, snap, roomID)
		}
	})

	// Overlay sheets for Chat actions, Inspector, Zoom, HTML Fragment, and Mail Canvas.
	ctl.viewMessageActionSheet(c)
	ctl.viewMentionSheet(c, snap, roomID)
	ctl.viewSkillSheet(c, snap, roomID)
	ctl.viewReactionSheet(c, roomID)
	ctl.viewForwardSheet(c, snap, roomID)
	ctl.viewZoomLightbox(c)
	ctl.viewHTMLPreviewSheet(c)
	ctl.viewMailCanvasSheet(c)
	ctl.viewJuryAndShieldSheets(c)
	ctl.viewSecretOverrideConfirmSheet(c)
	ctl.viewInspectorSheet(c, snap)
}

func (ctl *Controller) viewMessageRow(c *ui.Context, snap state.Snapshot, roomID string, m api.Message, isOwn, isThread, highlighted bool) {
	t := c.Theme()
	ex := theme.Extra(t)

	align := ui.Start
	if isOwn {
		align = ui.End
	}

	hasHTML := false
	for _, seg := range m.Segments {
		if seg.Type == "html_fragment" && strings.TrimSpace(seg.HTML) != "" {
			hasHTML = true
			break
		}
	}
	hasBubbleContent := (m.CardTitle != nil && *m.CardTitle != "") ||
		strings.TrimSpace(m.RawMessage) != "" ||
		hasHTML ||
		len(m.Attachments) > 0

	row := ui.Column(c.Key(m.ID)).FillWidth().AlignItems(align).Gap(6)
	if highlighted {
		row.Padding(8, 10).Radius(14).Background(ex.InfoTint).Border(1, ex.Brand.Alpha(0.35))
	}
	row.Children(func() {
		// Clean own-message metadata aligned right above the user's obsidian pill (omitting redundant self-name).
		if isOwn {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.End).Gap(4).Children(func() {
				ui.Text(c, i18n.FormatRoomTime(m.CreatedAt)).FontSize(11.5).TextColor(ex.TextSubtle).NoWrap()
				moreBtn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).Padding(4, 6).Radius(14).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
					Role(ui.RoleButton).Label(i18n.T("chat.msg_actions_a11y"))
				if moreBtn.Pressed() {
					moreBtn.Background(t.SurfacePressed)
				}
				moreBtn.Children(func() {
					ui.Text(c, "\u2022\u2022\u2022").FontSize(11.5).FontWeight(700).TextColor(ex.TextSubtle).NoWrap()
				})
				if moreBtn.Clicked() {
					ctl.mu.Lock()
					mCopy := m
					ctl.msgActionTarget = &mCopy
					ctl.msgActionRoomID = roomID
					ctl.msgActionIsThread = isThread
					ctl.msgActionSheetOpen = true
					ctl.mu.Unlock()
				}
			})
		} else {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
				ui.Row(c).AlignItems(ui.Center).Gap(8).Grow(1).Basis(0).Clip().Children(func() {
					components.AvatarBadge(c, m.Author.DisplayName, 26)
					ui.Text(c, m.Author.DisplayName).FontSize(13.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
					if m.RoutineName != nil && *m.RoutineName != "" {
						components.StatusPill(c, i18n.Tf("chat.routine_label", map[string]any{"id": *m.RoutineName}), components.ToneInfo)
					}
					ui.Text(c, i18n.FormatRoomTime(m.CreatedAt)).FontSize(11.5).TextColor(ex.TextSubtle).NoWrap().Shrink(0)
				})
				moreBtn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).Padding(4, 6).Radius(14).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
					Role(ui.RoleButton).Label(i18n.T("chat.msg_actions_a11y"))
				if moreBtn.Pressed() {
					moreBtn.Background(t.SurfacePressed)
				}
				moreBtn.Children(func() {
					ui.Text(c, "\u2022\u2022\u2022").FontSize(11.5).FontWeight(700).TextColor(ex.TextSubtle).NoWrap()
				})
				if moreBtn.Clicked() {
					ctl.mu.Lock()
					mCopy := m
					ctl.msgActionTarget = &mCopy
					ctl.msgActionRoomID = roomID
					ctl.msgActionIsThread = isThread
					ctl.msgActionSheetOpen = true
					ctl.mu.Unlock()
				}
			})
		}

		// Grok/Claude-style conversation prose: asymmetric obsidian/charcoal pill bubble for user,
		// borderless editorial prose directly on the warm canvas for AI & peers.
		if hasBubbleContent {
			renderBody := func(titleColor ui.Color) {
				if m.CardTitle != nil && *m.CardTitle != "" {
					ui.Text(c, *m.CardTitle).FontSize(15).FontWeight(600).TextColor(titleColor)
				}
				if strings.TrimSpace(m.RawMessage) != "" {
					markdown.View(c, m.RawMessage, &markdown.Options{WrapCode: true})
				}
				// Inline html_fragment segments: render structured /jury verdicts natively;
				// other fragments render as summary + opt-in WebView preview sheet.
				for si, seg := range m.Segments {
					if seg.Type == "html_fragment" && strings.TrimSpace(seg.HTML) != "" {
						seg := seg
						if jv, ok := api.ExtractJuryVerdictCardFromHTML(seg.HTML); ok {
							ctl.viewJuryVerdictMessageCard(c, m.ID, si, jv)
							continue
						}
						title := seg.Content
						if title == "" {
							title = i18n.T("chat.html_widget_title")
						}
						pinnedWidget, isPinned := snap.FindPinnedWidgetBySource(roomID, m.ID)
						pinKey := roomID + ":" + m.ID
						ctl.mu.Lock()
						pinning := ctl.pinningKeys[pinKey]
						ctl.mu.Unlock()
						ui.Row(c.Key(si)).FillWidth().Padding(11, 13).Radius(14).Background(ex.MutedBg).
							AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(10).Wrap().Children(func() {
							ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
								ui.Text(c, title).FontSize(13.5).FontWeight(600).TextColor(t.Text)
								ui.Text(c, i18n.T("chat.html_widget_subtitle")).FontSize(12).TextColor(t.TextMuted)
							})
							ui.Row(c).AlignItems(ui.Center).Gap(6).Shrink(0).Children(func() {
								pinLbl := i18n.T("pinned.chat_pin_btn")
								if isPinned {
									pinLbl = i18n.T("pinned.chat_pinned_btn")
								} else if pinning {
									pinLbl = i18n.T("pinned.chat_pinning_btn")
								}
								pinBtn := components.CompactSecondaryButton(c, pinLbl, theme.IconPin, pinning || snap.ActiveHost == nil)
								if pinBtn.Clicked() {
									if isPinned {
										if ctl.nav.OnOpenPinnedCards != nil {
											ctl.nav.OnOpenPinnedCards(pinnedWidget.ID)
										}
									} else {
										ctl.pinHTMLFragmentAsync(roomID, m.ID, title, seg.HTML)
									}
								}
								prevBtn := components.CompactSecondaryButton(c, i18n.T("chat.preview_btn"), nil, false)
								if prevBtn.Clicked() {
									ctl.openHTMLPreviewForMessage(roomID, m.ID, title, seg.HTML)
								}
							})
						})
					}
				}
				// Image & File attachments (authenticated netimage + tap-to-zoom / share)
				for ai, att := range m.Attachments {
					att := att
					ctl.viewAttachment(c, ai, att)
				}
			}

			if isOwn {
				ownTheme := *t
				ownTheme.Dark = true
				ownTheme.Text = ex.OwnBubbleText
				ownTheme.TextMuted = ex.OwnBubbleText.Alpha(0.76)
				ownTheme.Background = ex.OwnBubbleBg
				ownTheme.Surface = ex.OwnBubbleBg
				ownTheme.Border = ex.OwnBubbleText.Alpha(0.16)
				ownTheme.Accent = ex.Brand
				ui.Row(c).FillWidth().Justify(ui.End).Padding(0, 0, 0, 44).Children(func() {
					bubble := ui.Themed(c, &ownTheme).Background(ex.OwnBubbleBg).
						Radius(20, 20, 6, 20).Padding(11, 15).Gap(7)
					bubble.Children(func() {
						renderBody(ex.OwnBubbleText)
					})
				})
			} else {
				ui.Column(c).FillWidth().Padding(0, 8, 2, 34).Gap(8).Children(func() {
					renderBody(t.Text)
				})
			}
		}

		// Inline Decision Card sits directly outside the bubble as a first-class elevated surface.
		if m.Card != nil {
			card := *m.Card
			components.DecisionCardView(c, roomID, roomTitle(snap, roomID), card, ctl.decisionStateFor(card.DecisionID), ctl.decisionCallbacks(snap))
		}

		// Active reactions & thread replies only (secondary actions live cleanly in the overflow ActionSheet).
		hasThreadReplies := !isThread && m.Thread != nil && m.Thread.ReplyCount > 0
		if len(m.Reactions) > 0 || hasThreadReplies {
			currentActorID := ""
			if snap.Identity != nil {
				for _, act := range snap.Identity.Actors {
					if snap.TenantID == "" || act.TenantID == snap.TenantID {
						currentActorID = act.ID
						break
					}
				}
			}
			actionJustify := ui.Start
			if isOwn {
				actionJustify = ui.End
			}
			ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Justify(actionJustify).Gap(4).Padding(0, 2).Children(func() {
				for _, rx := range m.Reactions {
					rx := rx
					reacted := rx.ReactedBy(currentActorID)
					rxBg := t.Surface
					rxBorder := ex.SubtleBorder
					if reacted {
						rxBg = ex.BrandTint
						rxBorder = ex.Brand.Alpha(0.32)
					}
					pill := ui.Row(c.Key("rx_" + rx.ReactionID)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
						AlignItems(ui.Center).Justify(ui.Center).
						Role(ui.RoleButton).Label(i18n.Tf("chat.react_a11y", map[string]any{"emoji": rx.ReactionID}))
					if pill.Pressed() {
						rxBg = t.SurfacePressed
					}
					pill.Children(func() {
						ui.Row(c).Height(26).Padding(0, 8).Radius(6).Background(rxBg).Border(0.75, rxBorder).
							AlignItems(ui.Center).Justify(ui.Center).Children(func() {
							ui.Text(c, fmt.Sprintf("%s %d", rx.DisplayEmoji(), rx.Count())).FontSize(11.5).FontWeight(500).TextColor(t.Text).NoWrap()
						})
					})
					if pill.Clicked() {
						ctl.toggleReactionAsync(roomID, m.ID, rx.ReactionID, reacted)
					}
				}
				if hasThreadReplies {
					thBg := ex.BrandTint
					thBtn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
						AlignItems(ui.Center).Justify(ui.Center).Role(ui.RoleButton).Label(i18n.T("chat.thread_btn"))
					if thBtn.Pressed() {
						thBg = t.SurfacePressed
					}
					thBtn.Children(func() {
						ui.Row(c).Height(26).Padding(0, 9).Radius(6).Background(thBg).Border(0.75, ex.Brand.Alpha(0.28)).
							AlignItems(ui.Center).Justify(ui.Center).Children(func() {
							ui.Text(c, i18n.Tf("chat.thread_replies", map[string]any{"count": m.Thread.ReplyCount})+" ›").FontSize(11.5).FontWeight(600).TextColor(ex.BrandText).NoWrap()
						})
					})
					if thBtn.Clicked() {
						ctl.store.Routers[state.TabRooms].Push("/rooms/" + roomID + "/thread/" + m.Thread.ThreadRoomID)
					}
				}
			})
		}
	})
}

func (ctl *Controller) viewMessageActionSheet(c *ui.Context) {
	ctl.mu.Lock()
	target := ctl.msgActionTarget
	roomID := ctl.msgActionRoomID
	isThread := ctl.msgActionIsThread
	ctl.mu.Unlock()
	if target == nil {
		ctl.msgActionSheetOpen = false
		return
	}
	m := *target
	actions := []mobile.Action{
		{
			Label: i18n.T("chat.add_react"),
			OnTap: func() {
				ctl.mu.Lock()
				mCopy := m
				ctl.reactTargetMsg = &mCopy
				ctl.reactSheetOpen = true
				ctl.mu.Unlock()
			},
		},
		{
			Label: i18n.T("chat.reply"),
			OnTap: func() {
				ctl.mu.Lock()
				mCopy := m
				ctl.replyTarget[roomID] = &mCopy
				ctl.mu.Unlock()
			},
		},
		{
			Label: i18n.T("chat.pin"),
			OnTap: func() {
				go func() {
					if cl := ctl.store.Client(); cl != nil {
						if err := cl.PutMessagePin(context.Background(), roomID, m.ID); err != nil {
							ctl.store.SetTransientError(api.PresentError(err))
							return
						}
						ctl.store.SetStatusMessage(i18n.T("chat.toast.pinned"))
					}
				}()
			},
		},
		{
			Label: i18n.T("chat.forward"),
			OnTap: func() {
				ctl.mu.Lock()
				mCopy := m
				ctl.forwardTargetMsg = &mCopy
				ctl.forwardSheetOpen = true
				ctl.mu.Unlock()
			},
		},
	}
	if !isThread {
		actions = append(actions, mobile.Action{
			Label: i18n.T("chat.thread_btn"),
			OnTap: func() {
				go func() {
					if cl := ctl.store.Client(); cl != nil {
						if th, err := cl.CreateOrGetMessageThread(context.Background(), roomID, m.ID); err == nil {
							ctl.ensureRoomLoaded(th.ID)
							ctl.store.EnqueueUI(func() {
								ctl.store.Routers[state.TabRooms].Push("/rooms/" + roomID + "/thread/" + th.ID)
							})
						} else {
							ctl.store.SetTransientError(api.PresentError(err))
						}
					}
				}()
			},
		})
	}
	if strings.TrimSpace(m.RawMessage) != "" {
		actions = append(actions, mobile.Action{
			Label: i18n.T("chat.copy_text"),
			OnTap: func() {
				mygo.Clipboard.WriteText(m.RawMessage)
				ctl.store.SetStatusMessage(i18n.T("chat.toast.copied"))
			},
		})
	}
	components.ActionSheet(c, &ctl.msgActionSheetOpen, mobile.ActionSheetOptions{
		Title:  i18n.T("chat.msg_actions_title"),
		Cancel: i18n.T("common.cancel"),
	}, actions...)
}

func (ctl *Controller) viewAttachment(c *ui.Context, idx int, att api.MessageAttachment) {
	t := c.Theme()
	ex := theme.Extra(t)
	cl := ctl.store.Client()
	contentPath := fmt.Sprintf("/v0/document-versions/%s/content", att.DocumentVersionID)
	resolvedURL := contentPath
	if cl != nil {
		resolvedURL = cl.ResolveEndpointURL(contentPath)
	}

	if strings.HasPrefix(strings.ToLower(att.MediaType), "image/") {
		imgBox := ui.Box(c.Key(idx)).FillWidth().Height(150).Radius(8).Clip().Border(1, t.Border).
			Role(ui.RoleButton).Label(i18n.Tf("chat.zoom_image_a11y", map[string]any{"name": att.Filename}))
		imgBox.Children(func() {
			netimage.Image(c, resolvedURL, netimage.Options{Fit: ui.Cover, MaxSide: 900, NoFade: true}).Fill()
		})
		if imgBox.Clicked() {
			ctl.openZoom(resolvedURL, att.Filename)
		}
		return
	}

	// Mail Canvas or generic file card
	ui.Row(c.Key(idx)).FillWidth().Padding(8, 10).Radius(8).Background(ex.MutedBg).
		Border(1, t.Border).AlignItems(ui.Center).Gap(8).Children(func() {
		ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
			ui.Text(c, att.Filename).FontSize(13).FontWeight(600).TextColor(t.Text).MaxLines(1)
			ui.Text(c, att.MediaType+" · "+i18n.FormatKB(int64(att.SizeBytes))).FontSize(11).TextColor(t.TextMuted)
		})
		if strings.Contains(strings.ToLower(att.MediaType), "mail") || strings.HasSuffix(strings.ToLower(att.Filename), ".mail.md") {
			mailBtn := components.SecondaryTouchButton(c, i18n.T("chat.open_mail"), false)
			if mailBtn.Clicked() {
				ctl.openMailCanvas(att.DocumentID)
			}
		} else {
			shareBtn := components.SecondaryTouchButton(c, i18n.T("chat.share"), false)
			if shareBtn.Clicked() {
				ctl.downloadAndShareAttachment(att)
			}
		}
	})
}

func (ctl *Controller) viewArchivedComposerBanner(c *ui.Context, snap state.Snapshot, target api.RoomListItem) {
	t := c.Theme()
	ex := theme.Extra(t)
	ctl.mu.Lock()
	var members []api.RoomMember
	if ctl.inspectorRoomID == target.ID {
		members = append([]api.RoomMember(nil), ctl.inspMembers...)
	}
	busy := ctl.archiveBusyRoomID == target.ID
	ctl.mu.Unlock()

	canRestore := canManageRoomArchive(snap, &target, members)
	msg := i18n.T("chat.archived_banner_member")
	if canRestore {
		msg = i18n.T("chat.archived_banner_owner")
	}
	displayName := roomDisplayName(target)
	ui.Column(c.Key("chat_archived_banner_"+target.ID)).FillWidth().Background(t.Background).
		Padding(8, 12, 12, 12).BorderWidth(0.5, 0, 0, 0).BorderColor(ex.Divider).Gap(8).Children(func() {
		ui.Row(c).FillWidth().Padding(10, 12).Radius(14).Background(ex.MutedBg).
			Border(0.75, ex.SubtleBorder).AlignItems(ui.Center).Gap(10).Children(func() {
			theme.IconBox(c, 16, ex.TextSubtle, theme.IconIssueArchived)
			ui.Text(c, msg).FontSize(12.5).LineHeight(1.35).TextColor(t.TextMuted).Grow(1).Basis(0)
			if canRestore {
				btn := components.CompactPrimaryButton(c, i18n.T("chat.restore_room_btn"), nil, busy)
				if btn.Clicked() {
					components.HapticLight()
					ctl.setRoomArchiveAsync(target.ID, displayName, false, false)
				}
			}
		})
	})
}

func (ctl *Controller) viewComposer(c *ui.Context, snap state.Snapshot, roomID string) {
	t := c.Theme()
	ex := theme.Extra(t)
	draft := ctl.store.GetDraft(roomID)

	ctl.mu.Lock()
	uploads := append([]api.MessageAttachmentUpload(nil), ctl.pendingUploads[roomID]...)
	replyMsg := ctl.replyTarget[roomID]
	uploading := ctl.uploadingRooms[roomID] > 0
	sending := ctl.sendingRooms[roomID]
	sendErr := ctl.sendErrors[roomID]
	guardRes := ctl.draftGuard[roomID]
	polishRes := ctl.polishPreview[roomID]
	undoDraft := ctl.polishUndo[roomID]
	ctl.mu.Unlock()

	draftGuardEnabled := snap.Prefs.EdgeAI.DraftGuardEnabled() && ctl.store.EdgeModel() != nil

	sendNow := func(text string) {
		text = strings.TrimSpace(text)
		// /jury slash command opens the local multi-persona Jury runner sheet
		// instead of spamming raw `/jury ...` text into the Room timeline.
		if topic, isJury := parseJurySlashTopic(text); isJury {
			ctl.OpenJuryRunner(roomID, topic)
			return
		}
		// Scenario D: Pre-send Local Secret Guard inspects outgoing drafts before network send.
		if draftGuardEnabled && text != "" {
			ctl.mu.Lock()
			overridden := ctl.secretOverride[roomID] == text
			ctl.mu.Unlock()
			if !overridden {
				if res, err := ctl.store.EdgeModel().GuardAndPolishDraft(context.Background(), text); err == nil && len(res.Findings) > 0 {
					cp := res
					ctl.mu.Lock()
					ctl.draftGuard[roomID] = &cp
					delete(ctl.polishPreview, roomID)
					ctl.mu.Unlock()
					components.HapticWarning()
					ctl.store.Notify()
					return
				}
			}
		}
		ctl.dispatchRoomMessage(roomID, text)
	}

	m := layout.Of(c)
	outerPadTop, outerPadH, outerPadBottom := float32(6), float32(12), float32(10)
	areaMinH, areaMaxH := float32(34), float32(116)
	if m.ShortHeight {
		// Tighten composer chrome on short displays (iPhone Duo cover 466x678, landscape)
		// so the conversation timeline retains comfortable scroll room.
		outerPadTop, outerPadH, outerPadBottom = 4, 10, 6
		areaMinH, areaMaxH = 30, 84
	}

	// Grok-inspired Floating Pill Composer Island docked cleanly above keyboard/bottom edge.
	composer := ui.Column(c).FillWidth().Background(t.Background).
		Padding(outerPadTop, outerPadH, outerPadBottom, outerPadH).Gap(8)
	composer.Children(func() {
		if sendErr != "" {
			components.StatusBanner(c, components.ToneDanger, sendErr, i18n.T("common.retry"), func() {
				sendNow(ctl.store.GetDraft(roomID))
			})
		}

		// Scenario D: Local Secret Guard alert card with one-tap Redact or Send Anyway.
		if guardRes != nil && len(guardRes.Findings) > 0 {
			gTone := components.ToneDanger
			gTitle := i18n.Tf("chat.edge_secret_blocked_title", map[string]any{"count": len(guardRes.Findings)})
			if guardRes.WarnOnly {
				gTone = components.ToneWarning
				gTitle = i18n.Tf("chat.edge_secret_warn_title", map[string]any{"count": len(guardRes.Findings)})
			}
			gBg := ex.DangerTint
			gBorder := t.Danger.Alpha(0.30)
			if guardRes.WarnOnly {
				gBg = ex.WarnTint
				gBorder = t.Warning.Alpha(0.30)
			}
			ui.Column(c).FillWidth().Padding(8, 10).Radius(8).Background(gBg).Border(0.75, gBorder).Gap(6).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
					components.StatusDotPill(c, gTitle, gTone)
				})
				for fi, f := range guardRes.Findings {
					if fi >= 3 {
						break
					}
					ui.Text(c.Key(fi), fmt.Sprintf("\u2022 %s (%s)", f.Label, f.Masked)).FontSize(12).TextColor(t.Text)
				}
				ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
					redactBtn := components.CompactPrimaryButton(c, i18n.T("chat.edge_redact_btn"), theme.IconShield, false)
					redactBtn.MinHeight(theme.TouchTarget)
					if redactBtn.Clicked() {
						components.HapticSuccess()
						ctl.store.SetDraft(roomID, guardRes.Redacted)
						ctl.mu.Lock()
						delete(ctl.draftGuard, roomID)
						delete(ctl.secretOverride, roomID)
						ctl.mu.Unlock()
						ctl.store.SetStatusMessage(i18n.T("chat.edge_redacted_toast"))
					}
					dualBtn := components.CompactSecondaryButton(c, i18n.T("privacy.shield_compare_btn"), nil, false)
					dualBtn.MinHeight(theme.TouchTarget)
					if dualBtn.Clicked() {
						ctl.OpenDraftGuardSheet(roomID)
					}
					overrideBtn := components.CompactSecondaryButton(c, i18n.T("chat.edge_send_anyway_btn"), nil, false)
					overrideBtn.MinHeight(theme.TouchTarget)
					if overrideBtn.Clicked() {
						cur := strings.TrimSpace(ctl.store.GetDraft(roomID))
						if cur == "" {
							cur = strings.TrimSpace(guardRes.Original)
						}
						if !guardRes.WarnOnly {
							components.HapticWarning()
							ctl.mu.Lock()
							ctl.secretOverrideConfirmRoomID = roomID
							ctl.secretOverrideConfirmText = cur
							ctl.secretOverrideConfirmCount = len(guardRes.Findings)
							ctl.secretOverrideConfirmOpen = true
							ctl.mu.Unlock()
						} else {
							ctl.mu.Lock()
							ctl.secretOverride[roomID] = cur
							delete(ctl.draftGuard, roomID)
							ctl.mu.Unlock()
							sendNow(cur)
						}
					}
					dismBtn := components.CompactSecondaryButton(c, i18n.T("common.dismiss"), nil, false)
					dismBtn.MinHeight(theme.TouchTarget)
					if dismBtn.Clicked() {
						ctl.mu.Lock()
						delete(ctl.draftGuard, roomID)
						ctl.mu.Unlock()
					}
				})
			})
		}

		// Scenario D: One-tap offline typo & tone polish preview.
		if polishRes != nil && polishRes.PolishChanged {
			ui.Column(c).FillWidth().Padding(8, 10).Radius(8).Background(ex.BrandTint).
				Border(0.75, ex.Brand.Alpha(0.28)).Gap(6).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
					components.StatusDotPill(c, i18n.T("chat.edge_polish_preview_title"), components.ToneBrand)
					if len(polishRes.PolishNotes) > 0 {
						ui.Text(c, strings.Join(polishRes.PolishNotes, " \u00b7 ")).FontSize(11).TextColor(t.TextMuted).Grow(1).Basis(0).TextAlign(ui.End).MaxLines(1)
					}
				})
				ui.Text(c, polishRes.Polished).FontSize(12.5).LineHeight(1.38).TextColor(t.Text)
				ui.Row(c).FillWidth().Gap(6).Children(func() {
					applyBtn := components.CompactPrimaryButton(c, i18n.T("chat.edge_polish_apply_btn"), theme.IconSparkle, false)
					applyBtn.MinHeight(theme.TouchTarget)
					if applyBtn.Clicked() {
						components.HapticSuccess()
						ctl.mu.Lock()
						ctl.polishUndo[roomID] = polishRes.Original
						delete(ctl.polishPreview, roomID)
						ctl.mu.Unlock()
						ctl.store.SetDraft(roomID, polishRes.Polished)
					}
					dismBtn := components.CompactSecondaryButton(c, i18n.T("common.dismiss"), nil, false)
					dismBtn.MinHeight(theme.TouchTarget)
					if dismBtn.Clicked() {
						ctl.mu.Lock()
						delete(ctl.polishPreview, roomID)
						ctl.mu.Unlock()
					}
				})
			})
		}

		if draftGuardEnabled && undoDraft != "" {
			ui.Row(c).FillWidth().Padding(4, 10).Radius(12).Background(ex.MutedBg).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
				components.StatusDotPill(c, i18n.T("chat.edge_polish_preview_title"), components.ToneBrand)
				ghostActionButton(c, i18n.T("chat.edge_polish_undo"), func() {
					ctl.store.SetDraft(roomID, undoDraft)
					ctl.mu.Lock()
					delete(ctl.polishUndo, roomID)
					ctl.mu.Unlock()
				})
			})
		}

		if replyMsg != nil {
			ui.Row(c).FillWidth().Padding(5, 10).Gap(8).Radius(10).Background(ex.MutedBg).AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
				ui.Text(c, i18n.Tf("chat.replying_to", map[string]any{"text": replyMsg.Author.DisplayName})).FontSize(12).TextColor(t.TextMuted).Grow(1).Basis(0).MaxLines(1)
				ghostActionButton(c, i18n.T("common.cancel"), func() {
					ctl.mu.Lock()
					delete(ctl.replyTarget, roomID)
					ctl.mu.Unlock()
				})
			})
		}

		// Attachment upload chips with remove button
		if len(uploads) > 0 || uploading {
			ui.Column(c).FillWidth().Gap(6).Children(func() {
				if uploading {
					ui.Row(c).FillWidth().Children(func() {
						components.StatusDotPill(c, i18n.T("chat.uploading"), components.ToneInfo)
					})
				}
				for _, up := range uploads {
					up := up
					ui.Row(c.Key(up.ID)).FillWidth().MinHeight(theme.TouchTarget).Padding(2, 4, 2, 12).Radius(10).Background(ex.MutedBg).
						Border(0.75, ex.SubtleBorder).Gap(6).AlignItems(ui.Center).Clip().Children(func() {
						ui.Text(c, up.Filename).FontSize(12).FontWeight(500).TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
						rmBtn := ui.Row(c).Size(theme.TouchTarget, theme.TouchTarget).AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Role(ui.RoleButton).Label(i18n.Tf("chat.remove_att_a11y", map[string]any{"name": up.Filename}))
						rmBtn.Children(func() { ui.Text(c, "×").FontSize(14).TextColor(t.Danger) })
						if rmBtn.Clicked() {
							ctl.removeUploadAsync(roomID, up.ID)
						}
					})
				}
			})
		}

		// Contextual /jury launch banner & quiet DraftGuard shield capsule (only when active).
		ctl.viewJuryComposerAssist(c, roomID, draft, draftGuardEnabled, guardRes)

		// Sculpted V3 Swiss Ceramic Composer Island: clean TextAreaBase + inline tools + Cobalt Send button.
		island := ui.Column(c).FillWidth().Background(ex.ComposerBg).Radius(20).
			Border(1, ex.ComposerBorder).Padding(10, 10, 6, 16).Gap(4)
		if t.Dark {
			island.InsetShadow(0, 1, 0, 0, ex.CardHighlight)
		} else {
			island.Shadow(0, 3, 14, 0, ex.CardShadow)
		}
		island.Children(func() {
			area := ui.TextAreaBase(c.Key("draft_"+roomID), &draft).FillWidth().MinHeight(areaMinH).MaxHeight(areaMaxH).
				Padding(4, 4, 2, 0).FontSize(15).TextColor(t.Text).
				Placeholder(i18n.T("chat.composer_placeholder")).Label(i18n.T("chat.composer_a11y")).Multiline(true)
			// Snapshot IME composing state during build; ui.Element handles expire before OnTextKey runs.
			composing := area.Composing()
			area.OnTextKey(func(k ui.TextKey) bool {
				if k.Key != ui.KeyEnter {
					return false
				}
				// Never submit during IME composition; Cmd/Ctrl+Enter always sends;
				// bare Enter sends only when ComposerReturnSends is enabled.
				if composing {
					return false
				}
				isCmdOrCtrl := k.Mods&(ui.Super|ui.Ctrl) != 0
				if isCmdOrCtrl || (k.Mods == 0 && snap.ComposerReturnSends) {
					txt := k.Text()
					if strings.TrimSpace(txt) != "" || len(uploads) > 0 {
						sendNow(txt)
					}
					return true
				}
				return false
			})
			if area.Changed() {
				ctl.store.SetDraft(roomID, draft)
				ctl.mu.Lock()
				delete(ctl.draftGuard, roomID)
				delete(ctl.polishPreview, roomID)
				if ctl.secretOverride[roomID] != strings.TrimSpace(draft) {
					delete(ctl.secretOverride, roomID)
				}
				ctl.mu.Unlock()
			}

			// Bottom action rail tucked smoothly inside the composer island.
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
				ui.ScrollHorizontal(c).Grow(1).Basis(0).Children(func() {
					ui.Row(c).Gap(4).AlignItems(ui.Center).Children(func() {
						composerToolChip(c, i18n.T("chat.photo"), func() { ctl.pickPhotoAndUpload(roomID) })
						composerToolChip(c, i18n.T("chat.file"), func() { ctl.pickFileAndUpload(roomID) })
						composerToolChip(c, i18n.T("chat.mention_btn"), func() {
							ctl.mu.Lock()
							ctl.mentionSheetOpen = true
							ctl.mu.Unlock()
						})
						composerToolChip(c, i18n.T("chat.skill_btn"), func() {
							ctl.mu.Lock()
							ctl.skillSheetOpen = true
							ctl.mu.Unlock()
						})
						if ctl.nav.OnOpenVoice != nil {
							composerToolChip(c, i18n.T("chat.voice_btn"), func() {
								ctl.nav.OnOpenVoice(roomID, roomTitle(snap, roomID))
							})
						}
						if draftGuardEnabled {
							composerToolChip(c, i18n.T("chat.edge_polish_btn"), func() {
								ctl.runComposerPolish(roomID)
							})
							composerToolChip(c, i18n.T("privacy.shield_chip_btn"), func() {
								ctl.OpenDraftGuardSheet(roomID)
							})
						}
						composerToolChip(c, i18n.T("jury.chip_btn"), func() {
							ctl.OpenJuryRunner(roomID, "")
						})
					})
				})

				canSend := !sending && (strings.TrimSpace(draft) != "" || len(uploads) > 0)
				sendLbl := i18n.T("chat.send")
				if sending {
					sendLbl = i18n.T("common.syncing")
				}
				sendBg := ex.MutedBg
				sendFg := ex.TextSubtle
				if canSend {
					sendBg = t.Accent
					sendFg = t.AccentText
				}
				sendBtn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).
					Role(ui.RoleButton).Label(sendLbl).Disabled(!canSend)
				if canSend && sendBtn.Pressed() {
					sendBtn.Scale(0.95, 0.95)
				}
				sendBtn.Children(func() {
					ui.Row(c).Height(34).Padding(0, 12).Radius(17).Background(sendBg).
						AlignItems(ui.Center).Justify(ui.Center).Gap(4).Children(func() {
						theme.IconBox(c, 15, sendFg, theme.IconSend)
						ui.Text(c, sendLbl).FontSize(12.5).FontWeight(600).TextColor(sendFg).NoWrap()
					})
				})
				if sendBtn.Clicked() {
					sendNow(draft)
				}
			})
		})
	})
}

// RunComposerPolish runs Scenario D local secret check & offline typo/tone polish
// on roomID's current composer draft.
func (ctl *Controller) RunComposerPolish(roomID string) {
	ctl.runComposerPolish(roomID)
}

func (ctl *Controller) dispatchRoomMessage(roomID, text string) {
	ctl.mu.Lock()
	if ctl.sendingRooms[roomID] {
		ctl.mu.Unlock()
		return
	}
	curUploads := append([]api.MessageAttachmentUpload(nil), ctl.pendingUploads[roomID]...)
	curReply := ctl.replyTarget[roomID]
	if text == "" && len(curUploads) == 0 {
		ctl.mu.Unlock()
		return
	}
	uploadIDs := make([]string, 0, len(curUploads))
	submittedUploads := make(map[string]bool, len(curUploads))
	for _, up := range curUploads {
		uploadIDs = append(uploadIDs, up.ID)
		submittedUploads[up.ID] = true
	}
	var replyID *string
	if curReply != nil {
		id := curReply.ID
		replyID = &id
	}
	ctl.sendingRooms[roomID] = true
	delete(ctl.sendErrors, roomID)
	delete(ctl.draftGuard, roomID)
	delete(ctl.secretOverride, roomID)
	delete(ctl.polishPreview, roomID)
	delete(ctl.polishUndo, roomID)
	ctl.mu.Unlock()

	// Preserve draft text, uploads, and reply target until SendMessage succeeds
	// so a failed send never destroys unsent user input, while leaving any
	// newer text/uploads/reply entered during the in-flight request intact.
	if strings.TrimSpace(ctl.store.GetDraft(roomID)) == "" && text != "" {
		ctl.store.SetDraft(roomID, text)
	}
	draftSeq := ctl.store.DraftSeq(roomID)
	components.HapticLight()
	go func() {
		_, err := ctl.store.SendMessageForDraftSeq(context.Background(), roomID, text, replyID, uploadIDs, draftSeq)
		ctl.mu.Lock()
		delete(ctl.sendingRooms, roomID)
		if err == nil {
			if len(submittedUploads) > 0 {
				remaining := make([]api.MessageAttachmentUpload, 0, len(ctl.pendingUploads[roomID]))
				for _, up := range ctl.pendingUploads[roomID] {
					if !submittedUploads[up.ID] {
						remaining = append(remaining, up)
					}
				}
				if len(remaining) == 0 {
					delete(ctl.pendingUploads, roomID)
				} else {
					ctl.pendingUploads[roomID] = remaining
				}
			}
			if replyID != nil {
				if cur := ctl.replyTarget[roomID]; cur != nil && cur.ID == *replyID {
					delete(ctl.replyTarget, roomID)
				}
			}
			delete(ctl.sendErrors, roomID)
			ctl.scrollToBottom[roomID] = true
		} else {
			ctl.sendErrors[roomID] = api.PresentError(err)
		}
		ctl.mu.Unlock()
		if err == nil {
			ctl.store.ClearDraftIfSeq(roomID, draftSeq)
		} else if strings.TrimSpace(ctl.store.GetDraft(roomID)) == "" && text != "" {
			ctl.store.SetDraft(roomID, text)
		}
		ctl.store.Notify()
	}()
}

func (ctl *Controller) viewSecretOverrideConfirmSheet(c *ui.Context) {
	ctl.mu.Lock()
	roomID := ctl.secretOverrideConfirmRoomID
	text := ctl.secretOverrideConfirmText
	count := ctl.secretOverrideConfirmCount
	ctl.mu.Unlock()
	if roomID == "" || text == "" {
		ctl.secretOverrideConfirmOpen = false
		return
	}
	if count < 1 {
		count = 1
	}
	components.ActionSheet(c, &ctl.secretOverrideConfirmOpen, mobile.ActionSheetOptions{
		Title:   i18n.T("chat.edge_send_anyway_confirm_title"),
		Message: i18n.Tf("chat.edge_send_anyway_confirm_body", map[string]any{"count": count}),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("chat.edge_send_anyway_confirm_btn"),
		Destructive: true,
		OnTap: func() {
			components.HapticWarning()
			ctl.mu.Lock()
			ctl.secretOverride[roomID] = text
			delete(ctl.draftGuard, roomID)
			ctl.mu.Unlock()
			ctl.dispatchRoomMessage(roomID, text)
		},
	})
}

func (ctl *Controller) runComposerPolish(roomID string) {
	em := ctl.store.EdgeModel()
	if em == nil {
		return
	}
	draft := strings.TrimSpace(ctl.store.GetDraft(roomID))
	if draft == "" {
		return
	}
	res, err := em.GuardAndPolishDraft(context.Background(), draft)
	if err != nil {
		return
	}
	cp := res
	ctl.mu.Lock()
	if len(res.Findings) > 0 {
		ctl.draftGuard[roomID] = &cp
		delete(ctl.polishPreview, roomID)
		ctl.mu.Unlock()
		components.HapticWarning()
		ctl.store.Notify()
		return
	}
	delete(ctl.draftGuard, roomID)
	if res.PolishChanged {
		ctl.polishPreview[roomID] = &cp
		ctl.mu.Unlock()
		components.HapticLight()
		ctl.store.Notify()
		return
	}
	delete(ctl.polishPreview, roomID)
	ctl.mu.Unlock()
	ctl.store.SetStatusMessage(i18n.T("chat.edge_polish_clean"))
}

func (ctl *Controller) decisionCallbacks(snap state.Snapshot) components.DecisionCardCallbacks {
	cb := components.DecisionCardCallbacks{
		ResolveURL: func(path string) string {
			if cl := ctl.store.Client(); cl != nil {
				return cl.ResolveEndpointURL(path)
			}
			return path
		},
		OnDecide: func(roomID, decisionID string, req api.DecisionRequest) {
			st := ctl.decisionStateFor(decisionID)
			ctl.store.Notify()
			go func() {
				_, err := ctl.store.DecideCard(context.Background(), roomID, decisionID, req)
				st.SetBusy("")
				if err != nil {
					st.SetError(api.PresentError(err))
				} else {
					st.SetError("")
				}
				ctl.store.Notify()
			}()
		},
		OnOpenSettingsKey: ctl.nav.OnOpenSettingsKey,
		OnOpenCompute:     ctl.nav.OnOpenCompute,
		OnZoomImage:       ctl.openZoom,
		CurrentActorID:    currentActorIDForTenant(snap),
		OnExpireNotify:    ctl.store.Notify,
	}
	if snap.Prefs.EdgeAI.DecisionTriageEnabled() && ctl.store.EdgeModel() != nil {
		cb.TriageCard = func(card api.DecisionRequestedMessageCard) *edgemodel.DecisionTriageResult {
			res := edgemodel.TriageTeamHubDecisionFast(card)
			return &res
		}
	}
	return cb
}

func (ctl *Controller) openZoom(url, title string) {
	ctl.mu.Lock()
	ctl.zoomURL = url
	ctl.zoomTitle = title
	ctl.zoomState.Reset()
	ctl.zoomOpen = true
	ctl.mu.Unlock()
}

func (ctl *Controller) viewZoomLightbox(c *ui.Context) {
	t := c.Theme()
	mobile.Sheet(c, &ctl.zoomOpen, mobile.SheetOptions{
		Detents: []float32{0.88},
		Label:   i18n.T("chat.image_viewer_title"),
	}, func() {
		ctl.mu.Lock()
		u := ctl.zoomURL
		title := ctl.zoomTitle
		ctl.mu.Unlock()
		ui.Column(c).Fill().Padding(8, 12, 16, 12).Gap(8).Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Children(func() {
				ui.Text(c, title).FontSize(15).FontWeight(600).TextColor(t.Text).MaxLines(1).Grow(1).Basis(0)
				if components.SecondaryTouchButton(c, i18n.T("common.close"), false).Clicked() {
					ctl.zoomOpen = false
				}
			})
			mobile.Zoomable(c, &ctl.zoomState, mobile.ZoomOptions{Min: 1, Max: 4, DoubleTap: 2}, func() {
				netimage.Image(c, u, netimage.Options{Fit: ui.Contain, MaxSide: 2048, NoFade: true}).Fill()
			}).FillWidth().Grow(1).Basis(0)
		})
	})
}

// allowHTMLFragmentNavigation enforces that untrusted inline HTML fragment
// WebViews can only load about:blank and never navigate to file://, linger://,
// javascript:, or external origins.
func allowHTMLFragmentNavigation(rawURL string) bool {
	u := strings.TrimSpace(rawURL)
	return u == "" || strings.EqualFold(u, "about:blank")
}

func (ctl *Controller) destroyHTMLWebView() {
	ctl.mu.Lock()
	wv := ctl.htmlWebView
	ctl.htmlWebView = nil
	ctl.mu.Unlock()
	if wv != nil {
		wv.Destroy()
	}
}

func (ctl *Controller) openHTMLPreview(title, html string) {
	ctl.openHTMLPreviewForMessage("", "", title, html)
}

func (ctl *Controller) openHTMLPreviewForMessage(roomID, msgID, title, html string) {
	ctl.destroyHTMLWebView()
	ctl.mu.Lock()
	ctl.htmlRoomID = strings.TrimSpace(roomID)
	ctl.htmlMsgID = strings.TrimSpace(msgID)
	ctl.htmlTitle = title
	ctl.htmlContent = html
	ctl.htmlOpen = true
	win := ctl.win
	var wv *mygo.WebView
	if win != nil {
		if created, err := win.NewWebView(mygo.WebViewOptions{
			Page: mygo.PageOptions{
				Untrusted: true,
			},
		}); err == nil {
			created.Page().OnWillNavigate(func(e *mygo.NavigateEvent) {
				if !allowHTMLFragmentNavigation(e.URL) {
					e.PreventDefault()
				}
			})
			ctl.htmlWebView = created
			wv = created
		}
	}
	ctl.mu.Unlock()
	if wv != nil {
		wv.Page().LoadHTML(html, "")
	}
}

func (ctl *Controller) viewHTMLPreviewSheet(c *ui.Context) {
	t := c.Theme()
	wasOpen := ctl.htmlOpen
	mobile.Sheet(c, &ctl.htmlOpen, mobile.SheetOptions{
		Detents: []float32{0.75, 0.92},
		Label:   i18n.T("chat.html_preview_title"),
	}, func() {
		ctl.mu.Lock()
		title := ctl.htmlTitle
		html := ctl.htmlContent
		htmlRoomID := ctl.htmlRoomID
		htmlMsgID := ctl.htmlMsgID
		pinning := htmlRoomID != "" && htmlMsgID != "" && ctl.pinningKeys[htmlRoomID+":"+htmlMsgID]
		wv := ctl.htmlWebView
		ctl.mu.Unlock()
		snap := ctl.store.Snapshot()
		pinnedWidget, isPinned := snap.FindPinnedWidgetBySource(htmlRoomID, htmlMsgID)
		ui.Column(c).Fill().Padding(10, 14, 16, 14).Gap(8).Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
				ui.Text(c, title).FontSize(16).Bold().TextColor(t.Text).Grow(1).Basis(0).MaxLines(1)
				if htmlRoomID != "" && htmlMsgID != "" && strings.TrimSpace(html) != "" {
					lbl := i18n.T("pinned.chat_pin_btn")
					if isPinned {
						lbl = i18n.T("pinned.chat_pinned_btn")
					} else if pinning {
						lbl = i18n.T("pinned.chat_pinning_btn")
					}
					if components.CompactSecondaryButton(c, lbl, theme.IconPin, pinning || snap.ActiveHost == nil).Clicked() {
						if isPinned {
							ctl.htmlOpen = false
							ctl.destroyHTMLWebView()
							if ctl.nav.OnOpenPinnedCards != nil {
								ctl.nav.OnOpenPinnedCards(pinnedWidget.ID)
							}
						} else {
							ctl.pinHTMLFragmentAsync(htmlRoomID, htmlMsgID, title, html)
						}
					}
				}
				if components.SecondaryTouchButton(c, i18n.T("common.close"), false).Clicked() {
					ctl.htmlOpen = false
					ctl.destroyHTMLWebView()
				}
			})
			if wv != nil {
				ui.WebView(c, wv).FillWidth().Grow(1).Basis(0)
			} else {
				ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
					ui.Text(c, html).FontSize(12).TextColor(t.TextMuted)
				})
			}
		})
	})
	if wasOpen && !ctl.htmlOpen {
		ctl.destroyHTMLWebView()
	}
}

func (ctl *Controller) pinHTMLFragmentAsync(roomID, msgID, title, htmlFragment string) {
	roomID = strings.TrimSpace(roomID)
	msgID = strings.TrimSpace(msgID)
	if roomID == "" || msgID == "" || strings.TrimSpace(htmlFragment) == "" {
		return
	}
	pinKey := roomID + ":" + msgID
	ctl.mu.Lock()
	if ctl.pinningKeys == nil {
		ctl.pinningKeys = map[string]bool{}
	}
	if ctl.pinningKeys[pinKey] {
		ctl.mu.Unlock()
		return
	}
	ctl.pinningKeys[pinKey] = true
	ctl.sendErrors[roomID] = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	summary := api.BuildSafePinnedWidgetSummary(title, htmlFragment)
	preset := api.PinnedWidgetSizeMedium
	desktop := false
	req := api.CreatePinnedWidgetRequest{
		SourceRoomID:    roomID,
		SourceMessageID: msgID,
		Title:           title,
		HTMLFragment:    htmlFragment,
		SummaryJSON:     &summary,
		SizePreset:      &preset,
		DesktopPinned:   &desktop,
	}

	go func() {
		_, err := ctl.store.CreatePinnedWidget(context.Background(), req)
		ctl.mu.Lock()
		delete(ctl.pinningKeys, pinKey)
		if err != nil {
			ctl.sendErrors[roomID] = api.PresentError(err)
		} else {
			ctl.inlineNotice = i18n.T("pinned.created_toast")
		}
		ctl.mu.Unlock()
		ctl.store.Notify()
	}()
}

// OpenMailCanvas fetches and opens the Mail Canvas sheet for documentID.
func (ctl *Controller) openMailCanvas(docID string) {
	ctl.mu.Lock()
	ctl.mailDocID = docID
	ctl.mailState = nil
	ctl.mailError = ""
	ctl.mailBusy = true
	ctl.mailOpen = true
	ctl.mu.Unlock()
	ctl.store.Notify()
	go func() {
		defer ctl.store.Notify()
		cl := ctl.store.Client()
		if cl == nil {
			ctl.mu.Lock()
			if ctl.mailDocID == docID {
				ctl.mailBusy = false
				ctl.mailError = i18n.T("state.err.not_connected")
			}
			ctl.mu.Unlock()
			return
		}
		st, err := cl.GetMailCanvas(context.Background(), docID)
		ctl.mu.Lock()
		if ctl.mailDocID == docID {
			ctl.mailBusy = false
			if err != nil {
				ctl.mailError = api.PresentError(err)
			} else {
				ctl.mailState = &st
			}
		}
		ctl.mu.Unlock()
	}()
}

func (ctl *Controller) viewMailCanvasSheet(c *ui.Context) {
	mobile.Sheet(c, &ctl.mailOpen, mobile.SheetOptions{
		Detents: []float32{0.68, 0.90},
		Label:   i18n.T("chat.mail_canvas_title"),
	}, func() {
		ctl.mu.Lock()
		docID := ctl.mailDocID
		ms := ctl.mailState
		busy := ctl.mailBusy
		mErr := ctl.mailError
		ctl.mu.Unlock()

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(10).Children(func() {
				if mErr != "" {
					components.ErrorInline(c, mErr, func() { ctl.openMailCanvas(docID) })
				}
				if ms == nil {
					if busy {
						components.LoadingSkeleton(c, 2)
					}
					return
				}
				components.MailCanvasCard(c, docID, *ms, busy, components.MailCanvasCallbacks{
					OnSend: func(id string, st api.MailCanvasState) {
						ctl.mu.Lock()
						ctl.mailBusy = true
						ctl.mailError = ""
						ctl.mu.Unlock()
						ctl.store.Notify()
						go func() {
							defer func() {
								ctl.mu.Lock()
								ctl.mailBusy = false
								ctl.mu.Unlock()
								ctl.store.Notify()
							}()
							cl := ctl.store.Client()
							if cl == nil {
								msg := i18n.T("state.err.not_connected")
								ctl.mu.Lock()
								ctl.mailError = msg
								ctl.mu.Unlock()
								ctl.store.SetTransientError(msg)
								return
							}
							updated, err := cl.SendMailCanvas(context.Background(), id, api.SendMailCanvasRequest{
								RequestID:    fmt.Sprintf("mail_%d", time.Now().UnixNano()),
								SourceDigest: st.SourceDigest,
							})
							ctl.mu.Lock()
							if err != nil {
								ctl.mailError = api.PresentError(err)
							} else {
								ctl.mailState = &updated
							}
							ctl.mu.Unlock()
						}()
					},
					OnDecline: func(id string, _ api.MailCanvasState) {
						ctl.mu.Lock()
						ctl.mailBusy = true
						ctl.mailError = ""
						ctl.mu.Unlock()
						ctl.store.Notify()
						go func() {
							defer func() {
								ctl.mu.Lock()
								ctl.mailBusy = false
								ctl.mu.Unlock()
								ctl.store.Notify()
							}()
							cl := ctl.store.Client()
							if cl == nil {
								msg := i18n.T("state.err.not_connected")
								ctl.mu.Lock()
								ctl.mailError = msg
								ctl.mu.Unlock()
								ctl.store.SetTransientError(msg)
								return
							}
							updated, err := cl.DeclineMailCanvas(context.Background(), id)
							ctl.mu.Lock()
							if err != nil {
								ctl.mailError = api.PresentError(err)
							} else {
								ctl.mailState = &updated
							}
							ctl.mu.Unlock()
						}()
					},
				})
			})
		})
	})
}

func (ctl *Controller) viewMentionSheet(c *ui.Context, snap state.Snapshot, roomID string) {
	t := c.Theme()
	mobile.Sheet(c, &ctl.mentionSheetOpen, mobile.SheetOptions{Detents: []float32{0.5}, Label: i18n.T("chat.mention_sheet_a11y")}, func() {
		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 20, 16).Gap(8).Children(func() {
				ui.Text(c, i18n.T("chat.mention_sheet_title")).FontSize(16).Bold().TextColor(t.Text)
				for _, act := range snap.Actors {
					act := act
					row := ui.Row(c.Key("m_"+act.ID)).FillWidth().MinHeight(44).Padding(8, 10).Gap(8).
						Radius(10).Background(t.Surface).Border(1, t.Border).AlignItems(ui.Center).
						Role(ui.RoleButton).Label(i18n.Tf("chat.mention_a11y", map[string]any{"name": act.DisplayName}))
					row.Children(func() {
						components.AvatarBadge(c, act.DisplayName, 28)
						ui.Text(c, "@"+act.DisplayName).FontSize(14).TextColor(t.Text).Grow(1).Basis(0)
						components.StatusPill(c, i18n.ActorRoleLabel(act.Kind), components.ToneNeutral)
					})
					if row.Clicked() {
						cur := ctl.store.GetDraft(roomID)
						sep := ""
						if cur != "" && !strings.HasSuffix(cur, " ") {
							sep = " "
						}
						ctl.store.SetDraft(roomID, cur+sep+"@"+act.DisplayName+" ")
						ctl.mentionSheetOpen = false
					}
				}
			})
		})
	})
}

func (ctl *Controller) viewSkillSheet(c *ui.Context, snap state.Snapshot, roomID string) {
	t := c.Theme()
	mobile.Sheet(c, &ctl.skillSheetOpen, mobile.SheetOptions{Detents: []float32{0.5}, Label: i18n.T("chat.skill_sheet_a11y")}, func() {
		ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 16, 20, 16).Gap(8).Children(func() {
				ui.Text(c, i18n.T("chat.skill_sheet_title")).FontSize(16).Bold().TextColor(t.Text)
				// Built-in /jury multi-persona verdict runner entry.
				juryRow := ui.Row(c.Key("sk_builtin_jury")).FillWidth().MinHeight(48).Padding(8, 10).Gap(6).
					Radius(10).Background(t.Surface).Border(1, t.Border).AlignItems(ui.Center).
					Role(ui.RoleButton).Label(i18n.T("jury.sheet_title"))
				juryRow.Children(func() {
					ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
						ui.Text(c, i18n.T("jury.chip_btn")).FontSize(14).FontWeight(600).TextColor(t.Accent)
						ui.Text(c, i18n.T("jury.sheet_sub")).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
					})
				})
				if juryRow.Clicked() {
					ctl.skillSheetOpen = false
					ctl.OpenJuryRunner(roomID, "")
				}
				if len(snap.SkillManifests) == 0 {
					ui.Text(c, i18n.T("chat.skill_empty")).FontSize(13).TextColor(t.TextMuted)
				}
				for _, sk := range snap.SkillManifests {
					sk := sk
					row := ui.Row(c.Key("sk_"+sk.SkillID)).FillWidth().MinHeight(48).Padding(8, 10).Gap(6).
						Radius(10).Background(t.Surface).Border(1, t.Border).AlignItems(ui.Center).
						Role(ui.RoleButton).Label(i18n.Tf("chat.skill_a11y", map[string]any{"id": sk.Name}))
					row.Children(func() {
						ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
							ui.Text(c, "/"+sk.Name).FontSize(14).FontWeight(600).TextColor(t.Accent)
							ui.Text(c, sk.Description).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
						})
					})
					if row.Clicked() {
						cur := ctl.store.GetDraft(roomID)
						sep := ""
						if cur != "" && !strings.HasSuffix(cur, " ") {
							sep = " "
						}
						ctl.store.SetDraft(roomID, cur+sep+"/"+sk.Name+" ")
						ctl.skillSheetOpen = false
					}
				}
			})
		})
	})
}

func (ctl *Controller) viewReactionSheet(c *ui.Context, roomID string) {
	quick := []struct{ id, label string }{
		{"thumbs_up", "👍"},
		{"heart", "❤️"},
		{"eyes", "👀"},
		{"tada", "🎉"},
		{"check", "✅"},
	}
	actions := make([]mobile.Action, 0, len(quick))
	for _, q := range quick {
		q := q
		actions = append(actions, mobile.Action{
			Label: q.label + " " + i18n.ReactionLabel(q.id),
			OnTap: func() {
				ctl.mu.Lock()
				target := ctl.reactTargetMsg
				ctl.mu.Unlock()
				if target != nil {
					ctl.toggleReactionAsync(roomID, target.ID, q.id, false)
				}
			},
		})
	}
	components.ActionSheet(c, &ctl.reactSheetOpen, mobile.ActionSheetOptions{Title: i18n.T("chat.react_sheet_title"), Cancel: i18n.T("common.cancel")}, actions...)
}

func (ctl *Controller) viewForwardSheet(c *ui.Context, snap state.Snapshot, fromRoomID string) {
	actions := make([]mobile.Action, 0, len(snap.Rooms))
	for _, rm := range snap.Rooms {
		if rm.ID == fromRoomID || rm.Kind == "thread" {
			continue
		}
		rm := rm
		actions = append(actions, mobile.Action{
			Label: i18n.Tf("chat.forward_to", map[string]any{"name": rm.Name}),
			OnTap: func() {
				ctl.mu.Lock()
				target := ctl.forwardTargetMsg
				ctl.mu.Unlock()
				if target == nil {
					return
				}
				go func() {
					cl := ctl.store.Client()
					if cl == nil {
						ctl.store.SetTransientError(i18n.T("state.err.not_connected"))
						return
					}
					if _, err := cl.ForwardRoomMessage(context.Background(), fromRoomID, target.ID, rm.ID, fmt.Sprintf("fwd_%d", time.Now().UnixNano())); err != nil {
						ctl.store.SetTransientError(api.PresentError(err))
						return
					}
					ctl.store.SetStatusMessage(i18n.Tf("chat.toast.forwarded", map[string]any{"name": rm.Name}))
				}()
			},
		})
	}
	components.ActionSheet(c, &ctl.forwardSheetOpen, mobile.ActionSheetOptions{Title: i18n.T("chat.forward_sheet_title"), Cancel: i18n.T("common.cancel")}, actions...)
}

func (ctl *Controller) toggleReactionAsync(roomID, msgID, reactionID string, remove bool) {
	go func() {
		cl := ctl.store.Client()
		if cl == nil {
			return
		}
		if remove {
			_ = cl.DeleteMessageReaction(context.Background(), roomID, msgID, reactionID)
		} else {
			_ = cl.PutMessageReaction(context.Background(), roomID, msgID, reactionID)
		}
		_ = ctl.store.LoadRoomMessages(context.Background(), roomID, false)
	}()
}

func (ctl *Controller) pickPhotoAndUpload(roomID string) {
	go func() {
		paths, err := imagepicker.Pick(context.Background(), imagepicker.Options{Limit: 1})
		if err != nil {
			if errors.Is(err, errors.ErrUnsupported) {
				ctl.pickFileAndUpload(roomID)
			}
			return
		}
		if len(paths) > 0 {
			ctl.uploadFilePath(roomID, paths[0], "image/jpeg")
		}
	}()
}

func (ctl *Controller) pickFileAndUpload(roomID string) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{Title: i18n.T("chat.pick_attach")})
		if err != nil || len(paths) == 0 {
			return
		}
		ctl.uploadFilePath(roomID, paths[0], "application/octet-stream")
	}()
}

func (ctl *Controller) uploadFilePath(roomID, path, mediaType string) {
	cl := ctl.store.Client()
	if cl == nil {
		ctl.store.SetTransientError(i18n.T("state.err.not_connected"))
		ctl.store.Notify()
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		ctl.store.SetTransientError(i18n.Tf("chat.err_read_attach", map[string]any{"err": err.Error()}))
		ctl.store.Notify()
		return
	}
	ctl.mu.Lock()
	ctl.uploadingRooms[roomID]++
	ctl.mu.Unlock()
	ctl.store.Notify()
	up, err := cl.UploadMessageAttachment(context.Background(), roomID, filepath.Base(path), mediaType, data, fmt.Sprintf("up_%d", time.Now().UnixNano()))
	ctl.mu.Lock()
	if ctl.uploadingRooms[roomID] <= 1 {
		delete(ctl.uploadingRooms, roomID)
	} else {
		ctl.uploadingRooms[roomID]--
	}
	if err == nil {
		ctl.pendingUploads[roomID] = append(ctl.pendingUploads[roomID], up)
	}
	ctl.mu.Unlock()
	if err != nil {
		ctl.store.SetTransientError(i18n.Tf("chat.err_upload_attach", map[string]any{"err": api.PresentError(err)}))
	}
	ctl.store.Notify()
}

func (ctl *Controller) removeUploadAsync(roomID, uploadID string) {
	ctl.mu.Lock()
	cur := ctl.pendingUploads[roomID]
	next := cur[:0]
	for _, up := range cur {
		if up.ID != uploadID {
			next = append(next, up)
		}
	}
	ctl.pendingUploads[roomID] = next
	ctl.mu.Unlock()
	ctl.store.Notify()
	go func() {
		if cl := ctl.store.Client(); cl != nil {
			_ = cl.CancelMessageAttachmentUpload(context.Background(), roomID, uploadID)
		}
	}()
}

func (ctl *Controller) downloadAndShareAttachment(att api.MessageAttachment) {
	go func() {
		cl := ctl.store.Client()
		if cl == nil {
			return
		}
		data, _, err := cl.DownloadDocumentVersion(context.Background(), att.DocumentVersionID)
		if err != nil {
			ctl.store.SetTransientError(i18n.Tf("chat.err_download", map[string]any{"err": api.PresentError(err)}))
			return
		}
		tmpPath := filepath.Join(os.TempDir(), filepath.Base(att.Filename))
		if writeErr := os.WriteFile(tmpPath, data, 0o600); writeErr == nil {
			_ = mygo.Share(mygo.ShareOptions{Files: []string{tmpPath}})
		}
	}()
}

func ghostActionButton(c *ui.Context, label string, onTap func()) {
	t := c.Theme()
	ex := theme.Extra(t)
	btn := ui.Row(c).MinHeight(28).Padding(4, 7).Radius(8).Background(ui.Transparent).
		AlignItems(ui.Center).Justify(ui.Center).Role(ui.RoleButton).Label(label)
	if btn.Pressed() {
		btn.Background(ex.MutedBg)
	}
	btn.Children(func() {
		ui.Text(c, label).FontSize(11.5).FontWeight(500).TextColor(ex.TextSubtle).NoWrap()
	})
	if btn.Clicked() && onTap != nil {
		onTap()
	}
}

func composerToolChip(c *ui.Context, label string, onTap func()) {
	t := c.Theme()
	ex := theme.Extra(t)
	btn := ui.Row(c).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).Shrink(0).
		AlignItems(ui.Center).Justify(ui.Center).Role(ui.RoleButton).Label(label)
	chipBg := ex.MutedBg
	if btn.Pressed() {
		chipBg = t.SurfacePressed
	}
	btn.Children(func() {
		ui.Row(c).Height(28).Padding(0, 10).Radius(14).Background(chipBg).
			AlignItems(ui.Center).Justify(ui.Center).Children(func() {
			ui.Text(c, label).FontSize(11.5).FontWeight(500).TextColor(t.TextMuted).NoWrap()
		})
	})
	if btn.Clicked() && onTap != nil {
		onTap()
	}
}

func (ctl *Controller) chatScrollState(roomID string) *ui.ScrollState {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	if ctl.chatScrolls == nil {
		ctl.chatScrolls = map[string]*ui.ScrollState{}
	}
	sc, ok := ctl.chatScrolls[roomID]
	if !ok {
		sc = &ui.ScrollState{}
		ctl.chatScrolls[roomID] = sc
	}
	return sc
}

func (ctl *Controller) consumeScrollToBottom(roomID string) bool {
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	if !ctl.scrollToBottom[roomID] {
		return false
	}
	delete(ctl.scrollToBottom, roomID)
	return true
}

func formatElapsed(start time.Time) string {
	if start.IsZero() {
		return i18n.FormatElapsed(0)
	}
	return i18n.FormatElapsed(int64(time.Since(start).Seconds()))
}

type chatBackgroundTaskBanner struct {
	tone             components.Tone
	message          string
	actionLabelKey   string
	targetWorkItemID string
}

func resolveChatBackgroundTaskBanner(bgTasks []api.TenantRunningTask) chatBackgroundTaskBanner {
	badgeLbl, badgeTone := roomRunningTasksBadge(bgTasks)
	anyWaiting := false
	var firstWaiting *api.TenantRunningTask
	var waitingTarget *api.TenantRunningTask
	var runningTarget *api.TenantRunningTask

	for i := range bgTasks {
		t := bgTasks[i]
		hasWorkItem := strings.TrimSpace(t.WorkItemID) != ""
		if t.IsWaitingForApproval() {
			anyWaiting = true
			if firstWaiting == nil {
				cp := t
				firstWaiting = &cp
			}
			if waitingTarget == nil && hasWorkItem {
				cp := t
				waitingTarget = &cp
			}
		} else if runningTarget == nil && hasWorkItem {
			cp := t
			runningTarget = &cp
		}
	}

	bannerTone := badgeTone
	if anyWaiting {
		bannerTone = components.ToneWarning
	} else if bannerTone == components.ToneSuccess {
		bannerTone = components.ToneInfo
	}

	var targetTask *api.TenantRunningTask
	actionLabelKey := ""
	if anyWaiting {
		// Never substitute an unrelated running task for a waiting-for-approval CTA.
		if waitingTarget != nil {
			targetTask = waitingTarget
			actionLabelKey = "chat.bg_task_review"
		}
	} else if runningTarget != nil {
		targetTask = runningTarget
		actionLabelKey = "chat.bg_task_view"
	}

	bannerMsg := badgeLbl
	if len(bgTasks) == 1 && strings.TrimSpace(bgTasks[0].Title) != "" {
		bannerMsg = badgeLbl + " \u00b7 " + strings.TrimSpace(bgTasks[0].Title)
	} else if anyWaiting {
		displayTask := waitingTarget
		if displayTask == nil {
			displayTask = firstWaiting
		}
		if displayTask != nil && strings.TrimSpace(displayTask.Title) != "" {
			bannerMsg = badgeLbl + " \u00b7 " + strings.TrimSpace(displayTask.Title)
		}
	}

	targetWorkItemID := ""
	if targetTask != nil {
		targetWorkItemID = strings.TrimSpace(targetTask.WorkItemID)
	}
	return chatBackgroundTaskBanner{
		tone:             bannerTone,
		message:          bannerMsg,
		actionLabelKey:   actionLabelKey,
		targetWorkItemID: targetWorkItemID,
	}
}
