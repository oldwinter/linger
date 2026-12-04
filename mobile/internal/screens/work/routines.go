package work

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

type uiRoutineTime struct {
	at time.Time
}

var (
	routineKindKeys    = []string{"work.routines.cadence.daily", "work.routines.cadence.weekly", "work.routines.cadence.every_n_hours", "work.routines.cadence.every_n_minutes", "work.routines.cadence.once"}
	routineKindValues  = []string{"daily", "weekly", "every_n_hours", "every_n_minutes", "once"}
	routineHoursItems  = []string{"00", "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12", "13", "14", "15", "16", "17", "18", "19", "20", "21", "22", "23"}
	routineMinItems    = []string{"00", "10", "20", "30", "40", "50"}
	routineIntvItems   = []string{"1", "2", "4", "6", "12", "24"}
	routineMinIntvOpts = []string{"10", "20", "30", "40", "50"}
	routineTZItems     = []string{"UTC", "America/Los_Angeles", "America/New_York", "Europe/London", "Asia/Shanghai"}
	weekdayAPIValues   = []string{"monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"}
)

func detectLocalTimezone() string {
	if name := strings.TrimSpace(time.Local.String()); name != "" && name != "Local" {
		return name
	}
	if tz := strings.TrimSpace(os.Getenv("TZ")); tz != "" && !strings.HasPrefix(tz, ":") {
		if _, err := time.LoadLocation(tz); err == nil {
			return tz
		}
	}
	if link, err := os.Readlink("/etc/localtime"); err == nil {
		if idx := strings.Index(link, "zoneinfo/"); idx >= 0 {
			candidate := strings.TrimSpace(link[idx+len("zoneinfo/"):])
			if candidate != "" {
				if _, err := time.LoadLocation(candidate); err == nil {
					return candidate
				}
			}
		}
	}
	return "UTC"
}

func defaultRoutineStartTime(now time.Time) time.Time {
	localNow := now.In(time.Local)
	target := localNow.Add(time.Hour)
	roundedMin := (target.Minute() / 10) * 10
	return time.Date(target.Year(), target.Month(), target.Day(), target.Hour(), roundedMin, 0, 0, localNow.Location())
}

func (s *Screen) ensureRoutineTZOptions(preferred string) {
	opts := append([]string(nil), routineTZItems...)
	addUnique := func(tz string) int {
		tz = strings.TrimSpace(tz)
		if tz == "" {
			return -1
		}
		for i, existing := range opts {
			if existing == tz {
				return i
			}
		}
		opts = append(opts, tz)
		return len(opts) - 1
	}
	localTZ := detectLocalTimezone()
	localIdx := addUnique(localTZ)
	selectedIdx := localIdx
	if idx := addUnique(preferred); idx >= 0 {
		selectedIdx = idx
	}
	if selectedIdx < 0 || selectedIdx >= len(opts) {
		selectedIdx = 0
	}
	s.routineFormTZOptions = opts
	s.routineFormTZIdx = selectedIdx
}

func (s *Screen) routineTZOptions() []string {
	if len(s.routineFormTZOptions) == 0 {
		s.ensureRoutineTZOptions("")
	}
	return s.routineFormTZOptions
}

func (s *Screen) initRoutineDefaults() {
	start := defaultRoutineStartTime(time.Now())
	s.routineFormTime = uiRoutineTime{at: start}
	s.routineFormHourIdx = start.Hour()
	s.routineFormMinIdx = start.Minute() / 10
	s.routineWeekdays[0] = true
	s.ensureRoutineTZOptions("")
}

func (s *Screen) viewRoutinesSegment(c *ui.Context) {
	t := c.Theme()
	m := layout.Of(c)

	s.mu.Lock()
	routines := append([]api.Routine(nil), s.routines...)
	rooms := append([]api.RoomListItem(nil), s.rooms...)
	s.mu.Unlock()

	filtered := make([]api.Routine, 0, len(routines))
	for _, rt := range routines {
		if s.routineRoomFilter == "" || rt.RoomID == s.routineRoomFilter {
			filtered = append(filtered, rt)
		}
	}

	ui.Scroll(c).FillWidth().Grow(1).Basis(0).TrackScroll(&s.scroll[SegmentRoutines]).Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Column(c).FillWidth().Padding(12, 16, 24, 16).Gap(10).Children(func() {
				if s.routineError != "" {
					components.StatusBanner(c, components.ToneDanger, s.routineError, i18n.T("common.dismiss"), func() {
						s.routineError = ""
					})
				}

				// Room filter bar + "+ Routine" CTA
				ex := theme.Extra(t)
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.ScrollHorizontal(c).Grow(1).Basis(0).Children(func() {
						ui.Row(c).Gap(6).Padding(1, 1).Role(ui.RoleTabList).Children(func() {
							allOn := s.routineRoomFilter == ""
							allRoomsLabel := i18n.T("work.routines.all_rooms")
							allBg, allFg, allBorder := ui.Transparent, t.TextMuted, ui.Transparent
							if allOn {
								allBg, allFg, allBorder = ex.ElevatedBg, t.Text, t.Border
							}
							allChip := ui.Row(c.Key("all")).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
								AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Role(ui.RoleTab).Label(allRoomsLabel).Checked(allOn)
							allChip.Children(func() {
								pill := ui.Row(c).Height(30).Padding(0, 10).Radius(6).Background(allBg).AlignItems(ui.Center)
								if allOn {
									pill.Border(0.75, allBorder)
								}
								pill.Children(func() {
									ui.Text(c, allRoomsLabel).FontSize(12.5).FontWeight(500).TextColor(allFg).NoWrap()
								})
							})
							if allChip.Clicked() {
								s.routineRoomFilter = ""
							}

							for _, rm := range rooms {
								rm := rm
								on := s.routineRoomFilter == rm.ID
								bg, fg, borderCol := ui.Transparent, t.TextMuted, ui.Transparent
								if on {
									bg, fg, borderCol = ex.ElevatedBg, t.Text, t.Border
								}
								chip := ui.Row(c.Key(rm.ID)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
									AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Role(ui.RoleTab).Label(rm.Name).Checked(on)
								chip.Children(func() {
									pill := ui.Row(c).Height(30).Padding(0, 10).Radius(6).Background(bg).AlignItems(ui.Center)
									if on {
										pill.Border(0.75, borderCol)
									}
									pill.Children(func() {
										ui.Text(c, rm.Name).FontSize(12.5).FontWeight(500).TextColor(fg).NoWrap()
									})
								})
								if chip.Clicked() {
									s.routineRoomFilter = rm.ID
								}
							}
						})
					})
					newBtn := components.CompactPrimaryButton(c, i18n.T("work.routines.new_short"), nil, false)
					if newBtn.Clicked() {
						s.openNewRoutineSheet(rooms)
					}
				})

				if len(filtered) == 0 {
					components.EmptyState(c, theme.IconLive, i18n.T("work.routines.empty_title"),
						i18n.T("work.routines.empty_body"),
						i18n.T("work.routines.create_btn"), func() {
							s.openNewRoutineSheet(rooms)
						})
					return
				}

				layout.TwoColumnCards(c, m.GridColumns, 10, len(filtered), func(i int) {
					rt := filtered[i]
					rowBusy := s.routineBusyID == rt.ID
					runBusy := s.routineRunBusyID == rt.ID
					card := ui.Column(c.Key(rt.ID)).FillWidth().Padding(13, 14).Gap(8).
						Radius(10).Background(t.Surface)
					components.ApplyCardElevation(card, t)
					card.Children(func() {
						ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
							ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
								ui.Text(c, rt.Name).FontSize(15.5).FontWeight(600).LetterSpacing(-0.15).TextColor(t.Text).MaxLines(2)
								ui.Text(c, s.roomName(rt.RoomID)+" \u00b7 "+formatRoutineCadence(rt)).
									FontSize(12).TextColor(t.TextMuted).MaxLines(2)
							})
							enabled := rt.Enabled
							sw := mobile.Switch(c, &enabled).Label(i18n.Tf("work.routines.enable_a11y", map[string]any{"title": rt.Name})).Disabled(rowBusy)
							if sw.Changed() {
								s.toggleRoutineEnabled(rt, enabled)
							}
						})

						if strings.TrimSpace(rt.Instruction) != "" {
							ui.Text(c, rt.Instruction).FontSize(13).LineHeight(1.38).TextColor(t.TextMuted).MaxLines(3)
						}

						ui.Row(c).FillWidth().Wrap().Gap(6).AlignItems(ui.Center).Children(func() {
							if rt.Enabled {
								components.StatusDotPill(c, i18n.T("common.enabled"), components.ToneSuccess)
							} else {
								components.StatusDotPill(c, i18n.T("common.paused"), components.ToneNeutral)
							}
							if rt.NextRunAt != nil {
								components.StatusPill(c, i18n.Tf("work.routines.next_run", map[string]any{"time": i18n.FormatDateTime(*rt.NextRunAt)}), components.ToneInfo)
							}
							components.StatusPill(c, i18n.Tf("work.routines.updated_run", map[string]any{"time": rt.UpdatedAt.Local().Format("15:04")}), components.ToneNeutral)
						})

						ui.Row(c).FillWidth().Gap(8).Children(func() {
							runLabel := i18n.T("work.routines.run_now")
							if runBusy {
								runLabel = i18n.T("work.routines.running")
							}
							runBtn := components.PrimaryTouchButton(c, runLabel, runBusy || rowBusy)
							runBtn.Grow(1).Basis(0).MinHeight(theme.TouchTarget)
							if runBtn.Clicked() {
								components.HapticLight()
								s.runRoutineNow(rt)
							}
							editBtn := components.SecondaryTouchButton(c, i18n.T("common.edit"), rowBusy)
							editBtn.Grow(1).Basis(0).MinHeight(theme.TouchTarget)
							if editBtn.Clicked() {
								s.openEditRoutineSheet(rt)
							}
							delBtn := components.DangerTouchButton(c, i18n.T("common.delete"), rowBusy)
							delBtn.MinHeight(theme.TouchTarget)
							if delBtn.Clicked() {
								cp := rt
								s.routineDeleteItem = &cp
								s.routineDeleteSheet = true
							}
						})
					})
				})
			})
		})
	})
}

func (s *Screen) openNewRoutineSheet(rooms []api.RoomListItem) {
	s.routineEditingID = ""
	s.routineEditingRev = 0
	s.routineSaveErr = ""
	s.routineSaving = false
	s.routineFormName = ""
	s.routineFormInstr = ""
	s.routineFormKind = 0
	s.routineFormIntvIdx = 1
	s.initRoutineDefaults()
	if s.routineRoomFilter != "" {
		s.routineFormRoomID = s.routineRoomFilter
	} else if len(rooms) > 0 {
		s.routineFormRoomID = rooms[0].ID
	}
	s.routineSheetOpen = true
}

func (s *Screen) openEditRoutineSheet(rt api.Routine) {
	s.routineEditingID = rt.ID
	s.routineEditingRev = rt.Revision
	s.routineFormRoomID = rt.RoomID
	s.routineFormName = rt.Name
	s.routineFormInstr = rt.Instruction
	s.routineSaveErr = ""
	s.routineSaving = false

	var cad api.RoutineCadence
	if len(rt.Cadence) > 0 && json.Unmarshal(rt.Cadence, &cad) == nil {
		for i, kv := range routineKindValues {
			if kv == cad.Kind {
				s.routineFormKind = i
				break
			}
		}
		today := time.Now().In(time.Local)
		if cad.Hour != nil && *cad.Hour >= 0 && *cad.Hour < 24 {
			s.routineFormHourIdx = *cad.Hour
			s.routineFormTime.at = time.Date(today.Year(), today.Month(), today.Day(), *cad.Hour, 0, 0, 0, today.Location())
		}
		if cad.Minute != nil {
			idx := (*cad.Minute) / 10
			if idx >= 0 && idx < len(routineMinItems) {
				s.routineFormMinIdx = idx
			}
			s.routineFormTime.at = time.Date(today.Year(), today.Month(), today.Day(), s.routineFormTime.at.Hour(), *cad.Minute, 0, 0, today.Location())
		}
		if cad.RunAt != nil {
			s.routineFormTime.at = cad.RunAt.In(time.Local)
		}
		s.ensureRoutineTZOptions(cad.Timezone)
		s.routineWeekdays = [7]bool{}
		for _, wd := range cad.Weekdays {
			for i, v := range weekdayAPIValues {
				if v == wd {
					s.routineWeekdays[i] = true
				}
			}
		}
	} else {
		s.ensureRoutineTZOptions("")
	}
	s.routineSheetOpen = true
}

// OpenRoutineEditorForTest exposes opening a routine edit sheet for deterministic tests.
func (s *Screen) OpenRoutineEditorForTest(rt api.Routine) {
	s.openEditRoutineSheet(rt)
}

func (s *Screen) viewRoutineFormSheet(c *ui.Context) {
	t := c.Theme()
	mobile.Sheet(c, &s.routineSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.92},
		Label:   i18n.T("work.routines.sheet_a11y"),
	}, func() {
		s.mu.Lock()
		rooms := append([]api.RoomListItem(nil), s.rooms...)
		s.mu.Unlock()

		ui.Column(c).Fill().Children(func() {
			ui.Scroll(c).FillWidth().Grow(1).Basis(0).Children(func() {
				ui.Column(c).FillWidth().Padding(12, 16, 28, 16).Gap(12).Children(func() {
					heading := i18n.T("work.routines.create_btn")
					if s.routineEditingID != "" {
						heading = i18n.T("work.routines.edit_btn")
					}
					ui.Text(c, heading).FontSize(18).Bold().TextColor(t.Text)

					if s.routineSaveErr != "" {
						components.StatusBanner(c, components.ToneDanger, s.routineSaveErr, i18n.T("common.dismiss"), func() {
							s.routineSaveErr = ""
						})
					}

					if s.routineEditingID == "" && len(rooms) > 0 {
						ui.Text(c, i18n.T("work.routines.target_room")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						ui.ScrollHorizontal(c).FillWidth().Children(func() {
							ui.Row(c).Gap(6).Children(func() {
								for _, rm := range rooms {
									rm := rm
									on := s.routineFormRoomID == rm.ID
									bg := theme.Extra(t).MutedBg
									fg := t.TextMuted
									if on {
										bg = t.Accent
										fg = t.AccentText
									}
									chip := ui.Row(c.Key(rm.ID)).MinHeight(theme.TouchTarget).MinWidth(theme.TouchTarget).
										AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Role(ui.RoleTab).Label(i18n.Tf("work.routines.room_chip_a11y", map[string]any{"name": rm.Name})).Checked(on).Disabled(s.routineSaving)
									chip.Children(func() {
										pill := ui.Row(c).Height(30).Padding(0, 10).Radius(6).Background(bg).AlignItems(ui.Center)
										pill.Children(func() {
											ui.Text(c, rm.Name).FontSize(12).FontWeight(500).TextColor(fg).NoWrap()
										})
									})
									if chip.Clicked() && !s.routineSaving {
										s.routineFormRoomID = rm.ID
									}
								}
							})
						})
					}

					components.FormField(c, i18n.T("work.routines.title_label"), i18n.T("work.routines.title_placeholder"), &s.routineFormName, false).Disabled(s.routineSaving)

					ui.Column(c).FillWidth().Gap(4).Children(func() {
						ui.Text(c, i18n.T("work.routines.instructions_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						ui.TextArea(c, &s.routineFormInstr).FillWidth().MinHeight(82).
							Placeholder(i18n.T("work.routines.instructions_placeholder")).
							Label(i18n.T("work.routines.instr_a11y")).Disabled(s.routineSaving)
					})

					kindLabels := make([]string, len(routineKindKeys))
					for i, k := range routineKindKeys {
						kindLabels[i] = i18n.T(k)
					}
					ui.Text(c, i18n.T("work.routines.cadence_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
					mobile.Wheel(c, &s.routineFormKind, kindLabels).Label(i18n.T("work.routines.cadence_a11y")).Disabled(s.routineSaving)

					kind := routineKindValues[s.routineFormKind%len(routineKindValues)]
					switch kind {
					case "daily", "weekly":
						if kind == "weekly" {
							ui.Text(c, i18n.T("work.routines.weekdays_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
							ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
								for i, dayKey := range weekdayAPIValues {
									lbl := i18n.WeekdayLabel(dayKey)
									on := s.routineWeekdays[i]
									bg := theme.Extra(t).MutedBg
									fg := t.TextMuted
									if on {
										bg = t.Accent
										fg = t.AccentText
									}
									chip := ui.Row(c.Key(i)).MinHeight(theme.TouchTarget).PaddingX(10).Radius(8).Background(bg).
										AlignItems(ui.Center).Role(ui.RoleCheckBox).Label(lbl).Checked(on).Disabled(s.routineSaving)
									chip.Children(func() {
										ui.Text(c, lbl).FontSize(12).FontWeight(600).TextColor(fg).NoWrap()
									})
									if chip.Clicked() && !s.routineSaving {
										s.routineWeekdays[i] = !s.routineWeekdays[i]
									}
								}
							})
						}
						ui.Text(c, i18n.T("work.routines.time_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						tp := mobile.TimePicker(c, &s.routineFormTime.at).Label(i18n.T("work.routines.time_a11y")).Disabled(s.routineSaving)
						if tp.Changed() {
							s.routineFormHourIdx = s.routineFormTime.at.Hour()
							s.routineFormMinIdx = s.routineFormTime.at.Minute() / 10
						}
					case "every_n_hours":
						ui.Text(c, i18n.T("work.routines.every_hours")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						mobile.Wheel(c, &s.routineFormIntvIdx, routineIntvItems).Label(i18n.T("work.routines.intv_hours_a11y")).Disabled(s.routineSaving)
					case "every_n_minutes":
						ui.Text(c, i18n.T("work.routines.every_minutes")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						mobile.Wheel(c, &s.routineFormMinIdx, routineMinIntvOpts).Label(i18n.T("work.routines.intv_mins_a11y")).Disabled(s.routineSaving)
					case "once":
						ui.Text(c, i18n.T("work.routines.once_datetime")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						mobile.DatePicker(c, &s.routineFormTime.at).Label(i18n.T("work.routines.date_a11y")).Disabled(s.routineSaving)
						mobile.TimePicker(c, &s.routineFormTime.at).Label(i18n.T("work.routines.time_a11y")).Disabled(s.routineSaving)
					}

					ui.Text(c, i18n.T("work.routines.timezone")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
					mobile.Wheel(c, &s.routineFormTZIdx, s.routineTZOptions()).Label(i18n.T("work.routines.timezone")).Disabled(s.routineSaving)
				})
			})
			ui.Divider(c)
			ui.Column(c).FillWidth().Padding(10, 16, 18, 16).Shrink(0).Children(func() {
				saveLabel := i18n.T("work.routines.save_btn")
				if s.routineSaving {
					saveLabel = i18n.T("common.saving")
				}
				disabled := s.routineSaving || strings.TrimSpace(s.routineFormName) == "" || strings.TrimSpace(s.routineFormInstr) == ""
				saveBtn := components.PrimaryTouchButton(c, saveLabel, disabled)
				saveBtn.FillWidth()
				if saveBtn.Clicked() {
					s.submitRoutineForm()
				}
			})
		})
	})
}

func (s *Screen) buildRoutineCadenceFromForm() api.RoutineCadence {
	kind := routineKindValues[s.routineFormKind%len(routineKindValues)]
	tzOpts := s.routineTZOptions()
	tz := tzOpts[s.routineFormTZIdx%len(tzOpts)]
	cad := api.RoutineCadence{
		Kind:     kind,
		Timezone: tz,
	}
	switch kind {
	case "daily", "weekly":
		h := s.routineFormTime.at.Hour()
		m := s.routineFormTime.at.Minute()
		cad.Hour = &h
		cad.Minute = &m
		if kind == "weekly" {
			var days []string
			for i, on := range s.routineWeekdays {
				if on {
					days = append(days, weekdayAPIValues[i])
				}
			}
			if len(days) == 0 {
				days = []string{"monday"}
			}
			cad.Weekdays = days
		}
	case "every_n_hours":
		hoursList := []int{1, 2, 4, 6, 12, 24}
		h := hoursList[s.routineFormIntvIdx%len(hoursList)]
		cad.IntervalHours = &h
	case "every_n_minutes":
		minsList := []int{10, 20, 30, 40, 50}
		m := minsList[s.routineFormMinIdx%len(minsList)]
		cad.IntervalMinutes = &m
	case "once":
		t := s.routineFormTime.at.UTC()
		cad.RunAt = &t
	}
	return cad
}

func (s *Screen) submitRoutineForm() {
	if s.routineSaving {
		return
	}
	client := s.client()
	if client == nil {
		s.routineSaveErr = i18n.T("work.routines.err_connect_first")
		return
	}
	name := strings.TrimSpace(s.routineFormName)
	instr := strings.TrimSpace(s.routineFormInstr)
	if name == "" || instr == "" {
		s.routineSaveErr = i18n.T("work.routines.err_required")
		return
	}
	editingID := s.routineEditingID
	editingRev := s.routineEditingRev
	roomID := s.routineFormRoomID
	if roomID == "" {
		s.mu.Lock()
		if len(s.rooms) > 0 {
			roomID = s.rooms[0].ID
		}
		s.mu.Unlock()
	}
	cadence := s.buildRoutineCadenceFromForm()

	s.routineSaving = true
	s.routineSaveErr = ""

	go func() {
		var saved api.Routine
		var err error
		if editingID == "" {
			saved, err = client.CreateRoomRoutineTyped(context.Background(), roomID, api.RoutineCreateInput{
				Name:        name,
				Instruction: instr,
				Cadence:     cadence,
			})
		} else {
			saved, err = client.UpdateRoutineTyped(context.Background(), editingID, api.RoutineUpdateInput{
				ExpectedRevision: editingRev,
				Name:             &name,
				Instruction:      &instr,
				Cadence:          &cadence,
			})
		}
		if err != nil {
			s.enqueueUI(func() {
				s.routineSaving = false
				s.routineSaveErr = api.PresentError(err)
			})
			return
		}
		s.replaceRoutine(saved)
		s.enqueueUI(func() {
			s.routineSaving = false
			s.routineSaveErr = ""
			s.routineSheetOpen = false
			s.toast(i18n.T("work.routines.toast.saved"))
		})
	}()
}

func (s *Screen) toggleRoutineEnabled(rt api.Routine, enabled bool) {
	client := s.client()
	if client == nil || s.routineBusyID != "" {
		return
	}
	s.routineBusyID = rt.ID
	s.routineError = ""
	go func() {
		updated, err := client.UpdateRoutineTyped(context.Background(), rt.ID, api.RoutineUpdateInput{
			ExpectedRevision: rt.Revision,
			Enabled:          &enabled,
		})
		s.enqueueUI(func() {
			s.routineBusyID = ""
			if err != nil {
				s.routineError = api.PresentError(err)
				return
			}
			s.replaceRoutine(updated)
		})
	}()
}

func (s *Screen) runRoutineNow(rt api.Routine) {
	client := s.client()
	if client == nil || s.routineRunBusyID != "" {
		return
	}
	s.routineRunBusyID = rt.ID
	s.routineError = ""
	go func() {
		updated, err := client.RunRoutineNowTyped(context.Background(), rt.ID)
		s.enqueueUI(func() {
			s.routineRunBusyID = ""
			if err != nil {
				s.routineError = api.PresentError(err)
				return
			}
			s.replaceRoutine(updated)
			s.toast(i18n.Tf("work.routines.toast.triggered", map[string]any{"title": rt.Name}))
		})
	}()
}

func (s *Screen) viewRoutineDeleteActionSheet(c *ui.Context) {
	rt := s.routineDeleteItem
	if rt == nil {
		s.routineDeleteSheet = false
		return
	}
	components.ActionSheet(c, &s.routineDeleteSheet, mobile.ActionSheetOptions{
		Title:   i18n.T("work.routines.delete_title"),
		Message: i18n.Tf("work.routines.delete_body", map[string]any{"title": rt.Name}),
		Cancel:  i18n.T("common.cancel"),
	}, mobile.Action{
		Label:       i18n.T("work.routines.delete_btn"),
		Destructive: true,
		OnTap: func() {
			s.deleteRoutine(*rt)
		},
	})
}

func (s *Screen) deleteRoutine(rt api.Routine) {
	client := s.client()
	if client == nil {
		return
	}
	s.routineBusyID = rt.ID
	s.routineError = ""
	go func() {
		err := client.DeleteRoutineWithRevision(context.Background(), rt.ID, rt.Revision)
		s.enqueueUI(func() {
			s.routineBusyID = ""
			if err != nil {
				s.routineError = api.PresentError(err)
				return
			}
			s.mu.Lock()
			var filtered []api.Routine
			for _, item := range s.routines {
				if item.ID != rt.ID {
					filtered = append(filtered, item)
				}
			}
			s.routines = filtered
			s.mu.Unlock()
			s.routineDeleteItem = nil
			s.toast(i18n.T("work.routines.toast.deleted"))
		})
	}()
}

func (s *Screen) replaceRoutine(rt api.Routine) {
	s.mu.Lock()
	found := false
	for i := range s.routines {
		if s.routines[i].ID == rt.ID {
			s.routines[i] = rt
			found = true
			break
		}
	}
	if !found {
		s.routines = append([]api.Routine{rt}, s.routines...)
	}
	s.mu.Unlock()
	if cs := s.cacheStore(); cs != nil {
		_ = cs.UpsertRoutines(context.Background(), []api.Routine{rt})
	}
}

func formatRoutineCadence(rt api.Routine) string {
	if len(rt.Listener) > 0 && string(rt.Listener) != "null" {
		return i18n.T("work.routines.summary.app_listener")
	}
	var cad api.RoutineCadence
	if len(rt.Cadence) == 0 || json.Unmarshal(rt.Cadence, &cad) != nil {
		return i18n.T("work.routines.summary.custom")
	}
	hh, mm := 9, 0
	if cad.Hour != nil {
		hh = *cad.Hour
	}
	if cad.Minute != nil {
		mm = *cad.Minute
	}
	hhmm := fmt.Sprintf("%02d:%02d", hh, mm)
	switch cad.Kind {
	case "daily":
		return i18n.Tf("work.routines.summary.daily", map[string]any{"time": hhmm, "tz": cad.Timezone})
	case "weekly":
		dayLabels := make([]string, 0, len(cad.Weekdays))
		for _, wd := range cad.Weekdays {
			dayLabels = append(dayLabels, i18n.WeekdayLabel(wd))
		}
		return i18n.Tf("work.routines.summary.weekly", map[string]any{"days": strings.Join(dayLabels, ", "), "time": hhmm})
	case "every_n_hours":
		if cad.IntervalHours != nil {
			return i18n.Tf("work.routines.summary.every_hours", map[string]any{"n": *cad.IntervalHours})
		}
		return i18n.T("work.routines.summary.hourly")
	case "every_n_minutes":
		if cad.IntervalMinutes != nil {
			return i18n.Tf("work.routines.summary.every_minutes", map[string]any{"n": *cad.IntervalMinutes})
		}
		return i18n.T("work.routines.summary.minutes_interval")
	case "once":
		if cad.RunAt != nil {
			return i18n.Tf("work.routines.summary.once_at", map[string]any{"time": i18n.FormatDateTime(*cad.RunAt)})
		}
		return i18n.T("work.routines.summary.once")
	default:
		return i18n.T("work.routines.summary.scheduled")
	}
}
