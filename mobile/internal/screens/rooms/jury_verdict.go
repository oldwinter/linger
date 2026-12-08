package rooms

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

type juryPresetOption struct {
	ID       string
	LabelKey string
}

var builtInJuryPresets = []juryPresetOption{
	{ID: "pragmatic_architect", LabelKey: "jury.preset_architect"},
	{ID: "sharp_pm", LabelKey: "jury.preset_pm"},
	{ID: "paranoid_security", LabelKey: "jury.preset_security"},
	{ID: "cost_controller", LabelKey: "jury.preset_cost"},
}

// juryRoomState stores strictly in-memory #07 /jury debate & DraftGuard dual-view
// state. Never written to SQLite; cleared on Close() or host change.
type juryRoomState struct {
	lastClient      *api.Client
	gen             uint64
	expandedCards   map[string]bool // keyed by msgID/debateID; collapsed by default
	shieldOpen      bool
	shieldSheetOpen bool // UI-thread-only mirror
	shieldRoomID    string
	shieldResult    *edgemodel.DraftGuardResult

	runnerOpen      bool
	runnerSheetOpen bool // UI-thread-only mirror
	runnerRoomID    string
	reqCancel       context.CancelFunc
	topicDraft      string
	contextDraft    string
	hybridMode      bool // false = single_local_multi_persona, true = hybrid_local_plus_cloud
	selectedPresets map[string]bool
	guard           *api.JuryMemoryGuardStatus
	guardLoading    bool
	running         bool
	posting         bool
	minJurorHint    bool
	errMsg          string
	previewCard     *api.JuryVerdictCard
	postedDebateID  string
	pendingIdemKey  string
	runnerScroll    ui.ScrollState
	shieldScroll    ui.ScrollState
}

func (j *juryRoomState) initDefaultsLocked() {
	if j.expandedCards == nil {
		j.expandedCards = map[string]bool{}
	}
	if j.selectedPresets == nil {
		j.selectedPresets = map[string]bool{
			"pragmatic_architect": true,
			"sharp_pm":            true,
			"paranoid_security":   true,
		}
	}
}

func (j *juryRoomState) resetLocked() {
	j.gen++
	if j.reqCancel != nil {
		j.reqCancel()
		j.reqCancel = nil
	}
	j.expandedCards = map[string]bool{}
	j.shieldOpen = false
	j.shieldRoomID = ""
	j.shieldResult = nil
	j.runnerOpen = false
	j.runnerRoomID = ""
	j.topicDraft = ""
	j.contextDraft = ""
	j.hybridMode = false
	j.selectedPresets = map[string]bool{
		"pragmatic_architect": true,
		"sharp_pm":            true,
		"paranoid_security":   true,
	}
	j.guard = nil
	j.guardLoading = false
	j.running = false
	j.posting = false
	j.minJurorHint = false
	j.errMsg = ""
	j.previewCard = nil
	j.postedDebateID = ""
	j.pendingIdemKey = ""
}

func (ctl *Controller) syncJuryClientChanged() {
	cl := ctl.store.Client()
	ctl.mu.Lock()
	ctl.jury.initDefaultsLocked()
	changed := ctl.jury.lastClient != nil && ctl.jury.lastClient != cl
	ctl.jury.lastClient = cl
	if changed {
		ctl.jury.resetLocked()
	}
	ctl.mu.Unlock()
}

// OpenDraftGuardSheet inspects roomID's current draft using the on-device
// DraftGuard engine and opens the dual-view Original vs Masked shield sheet.
func (ctl *Controller) OpenDraftGuardSheet(roomID string) {
	draft := ctl.store.GetDraft(roomID)
	var res *edgemodel.DraftGuardResult
	if em := ctl.store.EdgeModel(); em != nil && strings.TrimSpace(draft) != "" {
		if r, err := em.GuardAndPolishDraft(context.Background(), draft); err == nil {
			cp := r
			res = &cp
		}
	}
	if res == nil {
		res = &edgemodel.DraftGuardResult{
			Original: draft,
			Redacted: draft,
		}
	}
	ctl.mu.Lock()
	ctl.jury.shieldRoomID = roomID
	ctl.jury.shieldResult = res
	ctl.jury.shieldOpen = true
	ctl.mu.Unlock()
	ctl.store.Notify()
}

// OpenJuryRunner opens the /jury multi-persona debate sheet for roomID,
// pre-filling topic if provided and refreshing live 24 GB guard status.
func (ctl *Controller) OpenJuryRunner(roomID, topic string) {
	ctl.mu.Lock()
	ctl.jury.initDefaultsLocked()
	ctl.jury.runnerRoomID = roomID
	if trimmed := strings.TrimSpace(topic); trimmed != "" {
		ctl.jury.topicDraft = trimmed
	}
	ctl.jury.errMsg = ""
	ctl.jury.minJurorHint = false
	ctl.jury.postedDebateID = ""
	ctl.jury.runnerOpen = true
	needGuard := !ctl.jury.guardLoading
	ctl.mu.Unlock()
	ctl.store.Notify()
	if needGuard {
		ctl.refreshJuryGuardAsync()
	}
}

// parseJurySlashTopic reports whether text invokes `/jury` (with optional inline topic).
func parseJurySlashTopic(text string) (topic string, ok bool) {
	trimmed := strings.TrimSpace(text)
	lower := strings.ToLower(trimmed)
	if lower == "/jury" {
		return "", true
	}
	if strings.HasPrefix(lower, "/jury ") || strings.HasPrefix(lower, "/jury\t") || strings.HasPrefix(lower, "/jury\n") {
		return strings.TrimSpace(trimmed[len("/jury"):]), true
	}
	return "", false
}

func (ctl *Controller) refreshJuryGuardAsync() {
	cl := ctl.store.Client()
	if cl == nil {
		return
	}
	ctl.mu.Lock()
	ctl.jury.gen++
	gen := ctl.jury.gen
	ctl.jury.guardLoading = true
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		g, err := cl.GetLocalArenaGuard(ctx)
		ctl.mu.Lock()
		if ctl.jury.gen != gen || ctl.store.Client() != cl {
			ctl.mu.Unlock()
			return
		}
		ctl.jury.guardLoading = false
		if err == nil {
			cp := g
			ctl.jury.guard = &cp
		}
		ctl.mu.Unlock()
		ctl.store.Notify()
	}()
}

func (ctl *Controller) runJuryDebateAsync() {
	cl := ctl.store.Client()
	if cl == nil {
		return
	}
	ctl.mu.Lock()
	ctl.jury.initDefaultsLocked()
	if ctl.jury.running {
		ctl.mu.Unlock()
		return
	}
	topic := strings.TrimSpace(ctl.jury.topicDraft)
	ctxNote := strings.TrimSpace(ctl.jury.contextDraft)
	hybrid := ctl.jury.hybridMode
	var chosen []string
	for _, p := range builtInJuryPresets {
		if ctl.jury.selectedPresets[p.ID] {
			chosen = append(chosen, p.ID)
		}
	}
	if topic == "" {
		ctl.jury.errMsg = i18n.T("jury.err_topic_required")
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}
	if utf8.RuneCountInString(topic) > api.MaxJuryTopicRunes {
		ctl.jury.errMsg = i18n.Tf("jury.err_topic_too_long", map[string]any{"max": api.MaxJuryTopicRunes})
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}
	if len(chosen) < 2 {
		ctl.jury.errMsg = i18n.T("jury.err_min_jurors")
		ctl.mu.Unlock()
		ctl.store.Notify()
		return
	}

	// Build strict persona list honoring 24 GB single distinct local model guard.
	// Every local juror shares one non-empty local model ID (preferring the active
	// loaded model from LocalModels, falling back to "local-default"); hybrid cloud
	// juror uses "cloud-default" matching Web's jury-composer-dialog.tsx.
	localModelID := ctl.resolveJuryLocalModelID()
	personas := make([]api.LocalArenaDebatePersonaInput, 0, len(chosen))
	for i, pid := range chosen {
		prov := api.JuryProviderLocal
		modelID := localModelID
		if hybrid && i == 1 {
			prov = api.JuryProviderCloud
			modelID = api.DefaultJuryCloudModelID
		}
		personas = append(personas, api.LocalArenaDebatePersonaInput{
			PresetID: pid,
			ModelID:  modelID,
			Provider: prov,
		})
	}
	maxConc := 2
	maxPerTurn := 384
	maxTotal := 4096
	if ctl.jury.guard != nil {
		if ctl.jury.guard.MaxConcurrency > 0 {
			maxConc = ctl.jury.guard.MaxConcurrency
		}
		if ctl.jury.guard.HeavyModelSingleConcurrency {
			maxConc = 1
		}
		if ctl.jury.guard.DefaultMaxTokensPerTurn > 0 {
			maxPerTurn = ctl.jury.guard.DefaultMaxTokensPerTurn
		}
		if ctl.jury.guard.DefaultMaxTotalTokens > 0 {
			maxTotal = ctl.jury.guard.DefaultMaxTotalTokens
		}
	}
	gen := ctl.jury.gen
	ctx, cancel := context.WithTimeout(context.Background(), api.DefaultLocalArenaDebateTimeout)
	if ctl.jury.reqCancel != nil {
		ctl.jury.reqCancel()
	}
	ctl.jury.reqCancel = cancel
	ctl.jury.running = true
	ctl.jury.errMsg = ""
	ctl.jury.previewCard = nil
	ctl.jury.postedDebateID = ""
	ctl.jury.pendingIdemKey = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		defer cancel()
		resp, err := cl.RunLocalArenaDebate(ctx, api.LocalArenaDebateRequest{
			Topic:            topic,
			Context:          ctxNote,
			Personas:         personas,
			Rounds:           2,
			MaxConcurrency:   maxConc,
			MaxTokensPerTurn: maxPerTurn,
			MaxTotalTokens:   maxTotal,
		})
		ctl.mu.Lock()
		if ctl.jury.gen != gen || ctl.store.Client() != cl {
			ctl.mu.Unlock()
			return
		}
		ctl.jury.reqCancel = nil
		ctl.jury.running = false
		if err != nil {
			ctl.jury.errMsg = api.PresentError(err)
		} else {
			cp := resp.VerdictCard
			ctl.jury.previewCard = &cp
			ctl.jury.pendingIdemKey = newJuryIdempotencyKey()
		}
		ctl.mu.Unlock()
		ctl.store.Notify()
	}()
}

func (ctl *Controller) cancelJuryDebate() {
	ctl.mu.Lock()
	cancel := ctl.jury.reqCancel
	ctl.jury.reqCancel = nil
	ctl.jury.gen++
	ctl.jury.running = false
	ctl.jury.errMsg = ""
	ctl.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	ctl.store.Notify()
}

func (ctl *Controller) postJuryVerdictToRoomAsync() {
	cl := ctl.store.Client()
	if cl == nil {
		return
	}
	ctl.mu.Lock()
	if ctl.jury.posting || ctl.jury.previewCard == nil || strings.TrimSpace(ctl.jury.runnerRoomID) == "" {
		ctl.mu.Unlock()
		return
	}
	roomID := ctl.jury.runnerRoomID
	card := *ctl.jury.previewCard
	idemKey := ctl.jury.pendingIdemKey
	if idemKey == "" {
		idemKey = newJuryIdempotencyKey()
		ctl.jury.pendingIdemKey = idemKey
	}
	gen := ctl.jury.gen
	ctl.jury.posting = true
	ctl.jury.errMsg = ""
	ctl.mu.Unlock()
	ctl.store.Notify()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		resp, err := cl.PostRoomJuryVerdict(ctx, roomID, api.PostRoomJuryVerdictRequest{
			VerdictCard: card,
			Format:      api.RoomJuryFormatHTMLCard,
		}, idemKey)
		ctl.mu.Lock()
		if ctl.jury.gen != gen || ctl.store.Client() != cl {
			ctl.mu.Unlock()
			return
		}
		ctl.jury.posting = false
		if err != nil {
			ctl.jury.errMsg = api.PresentError(err)
			ctl.mu.Unlock()
			ctl.store.Notify()
			return
		}
		ctl.jury.postedDebateID = resp.VerdictCard.DebateID
		ctl.jury.runnerOpen = false
		ctl.mu.Unlock()
		// Clear `/jury ...` composer draft after committing the single verdict card.
		if _, isSlash := parseJurySlashTopic(ctl.store.GetDraft(roomID)); isSlash {
			ctl.store.SetDraft(roomID, "")
		}
		ctl.store.SetStatusMessage(i18n.T("jury.posted_toast"))
		_ = ctl.store.LoadRoomMessages(context.Background(), roomID, true)
		ctl.store.Notify()
	}()
}

func (ctl *Controller) resolveJuryLocalModelID() string {
	if ctl.store != nil {
		if lm := ctl.store.Snapshot().LocalModels; lm != nil {
			for _, mv := range lm.Models {
				if strings.EqualFold(strings.TrimSpace(mv.Model.State), "loaded") {
					if id := strings.TrimSpace(mv.Model.ID); id != "" {
						return id
					}
				}
			}
			for _, mv := range lm.Models {
				if strings.EqualFold(strings.TrimSpace(mv.Model.State), "idle") {
					if id := strings.TrimSpace(mv.Model.ID); id != "" {
						return id
					}
				}
			}
			for _, mv := range lm.Models {
				if id := strings.TrimSpace(mv.Model.ID); id != "" {
					return id
				}
			}
		}
	}
	return api.DefaultJuryLocalModelID
}

func newJuryIdempotencyKey() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return "mob-jury-" + hex.EncodeToString(b[:])
}

// viewJuryComposerAssist renders two contextual strips above the composer island
// ONLY when active (never alters empty-draft rooms_chat golden snapshot):
//  1. `/jury` slash quick-launch strip when the user types `/jury ...`.
//  2. Compact DraftGuard Shield capsule when draft is non-empty and Edge DraftGuard is enabled.
func (ctl *Controller) viewJuryComposerAssist(c *ui.Context, roomID, draft string, draftGuardEnabled bool, guardRes *edgemodel.DraftGuardResult) {
	t := c.Theme()
	ex := theme.Extra(t)

	if topic, isJury := parseJurySlashTopic(draft); isJury {
		ui.Row(c.Key("jury_slash_bar")).FillWidth().Padding(8, 12).Radius(14).
			Background(ex.BrandTint).Border(0.75, ex.Brand.Alpha(0.28)).
			AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(1).Children(func() {
				ui.Text(c, i18n.T("jury.slash_banner_title")).FontSize(12.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
				sub := i18n.T("jury.slash_banner_sub")
				if topic != "" {
					sub = topic
				}
				ui.Text(c, sub).FontSize(11.5).TextColor(t.TextMuted).MaxLines(1)
			})
			openBtn := components.CompactPrimaryButton(c, i18n.T("jury.open_runner_btn"), theme.IconSparkle, false)
			openBtn.MinHeight(theme.TouchTarget)
			if openBtn.Clicked() {
				ctl.OpenJuryRunner(roomID, topic)
			}
		})
	}

	// Quiet DraftGuard Shield capsule when composing text with on-device guard active.
	if draftGuardEnabled && strings.TrimSpace(draft) != "" && (guardRes == nil || len(guardRes.Findings) == 0) {
		ui.Row(c.Key("dg_capsule_" + roomID)).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
			capBtn := ui.Row(c).MinHeight(theme.TouchTarget).Padding(8, 12).Radius(22).
				Background(ex.OKTint).Border(0.75, t.Success.Alpha(0.3)).
				AlignItems(ui.Center).Gap(5).
				Role(ui.RoleButton).Label(i18n.T("privacy.shield_capsule_label"))
			capBtn.Children(func() {
				theme.IconBox(c, 12, t.Success, theme.IconShield)
				ui.Text(c, i18n.T("privacy.shield_capsule_label")).FontSize(11).FontWeight(600).TextColor(t.Success).MaxLines(1)
			})
			if capBtn.Clicked() {
				ctl.OpenDraftGuardSheet(roomID)
			}
		})
	}
}

// viewJuryVerdictMessageCard renders a native collapsible single-card /jury verdict
// inside the Room chat timeline (zero WebView / zero JS execution).
func (ctl *Controller) viewJuryVerdictMessageCard(c *ui.Context, msgID string, segIdx int, card api.JuryVerdictCard) {
	key := fmt.Sprintf("jv_%s_%d_%s", msgID, segIdx, card.DebateID)
	ctl.mu.Lock()
	ctl.jury.initDefaultsLocked()
	expanded, hasOverride := ctl.jury.expandedCards[key]
	if !hasOverride {
		expanded = !card.DetailsCollapsedByDefault
	}
	ctl.mu.Unlock()

	renderJuryVerdictCardView(c.Key(key), card, expanded, func() {
		ctl.mu.Lock()
		ctl.jury.initDefaultsLocked()
		ctl.jury.expandedCards[key] = !expanded
		ctl.mu.Unlock()
		ctl.store.Notify()
	})
}

// ViewJuryVerdictCardStandalone renders a JuryVerdictCard for headless visual previews and sheet previews.
func ViewJuryVerdictCardStandalone(c *ui.Context, card api.JuryVerdictCard, expanded bool, onToggle func()) {
	renderJuryVerdictCardView(c, card, expanded, onToggle)
}

func renderJuryVerdictCardView(c *ui.Context, card api.JuryVerdictCard, expanded bool, onToggle func()) {
	t := c.Theme()
	ex := theme.Extra(t)

	verdictTone, verdictLabel := juryVerdictToneAndLabel(card.VerdictLabel)

	container := ui.Column(c).FillWidth().Padding(13, 14).Radius(16).
		Background(t.Surface).Border(1, ex.SubtleBorder).Gap(9)
	components.ApplyCardElevation(container, t)
	container.Children(func() {
		// Header row: verdict lamp pill + compact tally + tokens.
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Wrap().Gap(6).Children(func() {
			components.StatusDotPill(c, verdictLabel, verdictTone)
			tally := i18n.Tf("jury.tally_summary", map[string]any{
				"support": card.Tallies.Support,
				"caution": card.Tallies.Caution,
				"oppose":  card.Tallies.Oppose,
				"abstain": card.Tallies.Abstain,
				"tokens":  card.TotalTokens,
			})
			ui.Text(c, tally).FontSize(11).FontWeight(500).TextColor(t.TextMuted).MaxLines(1)
		})

		// Topic & synthesis summary.
		ui.Text(c, card.Topic).FontSize(14.5).FontWeight(600).LetterSpacing(-0.15).TextColor(t.Text).MaxLines(3)
		ui.Text(c, card.Summary).FontSize(13).LineHeight(1.42).TextColor(t.TextMuted)

		// Optional Airlock redaction badge for hybrid cloud runs (compact intrinsic width).
		if card.AirlockRedactedCount != nil && *card.AirlockRedactedCount > 0 {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Children(func() {
				ui.Row(c).Padding(4, 10).Radius(999).Background(ex.OKTint).Border(0.75, t.Success.Alpha(0.28)).
					AlignItems(ui.Center).Gap(5).Children(func() {
					theme.IconBox(c, 12, t.Success, theme.IconShield)
					ui.Text(c, i18n.Tf("jury.airlock_redacted_badge", map[string]any{
						"count": *card.AirlockRedactedCount,
					})).FontSize(11).FontWeight(500).TextColor(t.Success).MaxLines(1)
				})
			})
		}

		// Juror vote lamp pills row.
		ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
			for i, j := range card.Jurors {
				dotColor := juryLampColor(t, j.Light)
				ui.Row(c.Key(fmt.Sprintf("jl_%d_%s", i, j.PersonaID))).
					Padding(5, 9).Radius(999).Background(ex.MutedBg).Border(0.75, ex.SubtleBorder).
					AlignItems(ui.Center).Gap(5).Children(func() {
					ui.Box(c).Size(8, 8).Radius(4).Background(dotColor).Shrink(0)
					ui.Text(c, j.Name).FontSize(11.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
					ui.Text(c, juryStanceLabel(j.Stance)).FontSize(10.5).TextColor(t.TextMuted).MaxLines(1)
					if j.Provider == api.JuryProviderCloud {
						ui.Text(c, i18n.T("jury.provider_cloud_short")).FontSize(9.5).FontWeight(600).TextColor(ex.Info).MaxLines(1)
					}
				})
			}
		})

		// Collapsible breakdown toggle (>= 44pt touch target).
		toggleLbl := i18n.Tf("jury.expand_details", map[string]any{"rounds": card.RoundsCompleted})
		if expanded {
			toggleLbl = i18n.Tf("jury.collapse_details", map[string]any{"rounds": card.RoundsCompleted})
		}
		toggleRow := ui.Row(c).FillWidth().MinHeight(theme.TouchTarget).Padding(8, 10).Radius(10).
			Background(ex.MutedBg).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).
			Role(ui.RoleButton).Label(toggleLbl)
		if toggleRow.Pressed() {
			toggleRow.Background(t.SurfacePressed)
		}
		toggleRow.Children(func() {
			ui.Text(c, toggleLbl).FontSize(12).FontWeight(600).TextColor(t.Text).MaxLines(1)
			icon := theme.IconChevronRight
			if expanded {
				icon = theme.IconChevronDown
			}
			theme.IconBox(c, 14, t.TextMuted, icon)
		})
		if toggleRow.Clicked() && onToggle != nil {
			onToggle()
		}

		if expanded {
			ui.Column(c).FillWidth().Gap(9).Padding(4, 2, 0, 2).Children(func() {
				// Per-juror headlines.
				for i, j := range card.Jurors {
					dotColor := juryLampColor(t, j.Light)
					ui.Column(c.Key(fmt.Sprintf("jd_%d_%s", i, j.PersonaID))).FillWidth().
						Padding(8, 10).Radius(10).Background(ex.MutedBg).Gap(3).Children(func() {
						ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
							ui.Row(c).AlignItems(ui.Center).Gap(6).Grow(1).Basis(0).Children(func() {
								ui.Box(c).Size(7, 7).Radius(3.5).Background(dotColor).Shrink(0)
								ui.Text(c, j.Name).FontSize(12.5).FontWeight(600).TextColor(t.Text).MaxLines(1)
							})
							meta := fmt.Sprintf("%s · %dms", juryProviderLabel(j.Provider), j.LatencyMs)
							ui.Text(c, meta).FontSize(10.5).TextColor(ex.TextSubtle).Shrink(0)
						})
						ui.Text(c, j.Headline).FontSize(12).LineHeight(1.38).TextColor(t.TextMuted)
					})
				}

				if len(card.Consensus) > 0 {
					ui.Text(c, i18n.T("jury.section_consensus")).FontSize(11).FontWeight(600).LetterSpacing(0.3).TextColor(t.Success)
					for i, item := range card.Consensus {
						ui.Text(c.Key(fmt.Sprintf("jc_%d", i)), "• "+item).FontSize(12).LineHeight(1.38).TextColor(t.Text)
					}
				}

				if len(card.Divergences) > 0 {
					jurorNames := make(map[string]string, len(card.Jurors))
					for _, j := range card.Jurors {
						if j.PersonaID != "" && j.Name != "" {
							jurorNames[j.PersonaID] = j.Name
						}
					}
					ui.Text(c, i18n.T("jury.section_divergences")).FontSize(11).FontWeight(600).LetterSpacing(0.3).TextColor(t.Warning)
					for i, div := range card.Divergences {
						ui.Column(c.Key(fmt.Sprintf("jdiv_%d", i))).FillWidth().Padding(7, 9).Radius(9).
							Background(ex.WarnTint).Gap(3).Children(func() {
							ui.Text(c, div.Topic).FontSize(12).FontWeight(600).TextColor(t.Text)
							for k, pos := range div.Positions {
								speaker := pos.PersonaID
								if name, ok := jurorNames[pos.PersonaID]; ok {
									speaker = name
								}
								ui.Text(c.Key(fmt.Sprintf("jp_%d", k)), fmt.Sprintf("%s: %s", speaker, pos.Stance)).
									FontSize(11.5).LineHeight(1.35).TextColor(t.TextMuted)
							}
						})
					}
				}

				if len(card.RecommendedNextSteps) > 0 {
					ui.Text(c, i18n.T("jury.section_next_steps")).FontSize(11).FontWeight(600).LetterSpacing(0.3).TextColor(t.TextMuted)
					for i, step := range card.RecommendedNextSteps {
						ui.Text(c.Key(fmt.Sprintf("jns_%d", i)), fmt.Sprintf("%d. %s", i+1, step)).FontSize(12).LineHeight(1.38).TextColor(t.Text)
					}
				}

				// 24 GB unified-memory guard metadata footnote.
				ui.Text(c, i18n.Tf("jury.guard_card_footnote", map[string]any{
					"mode": juryModeLabel(card.JuryMode),
					"conc": card.MemoryGuard.EffectiveConcurrency,
					"kv":   fmt.Sprintf("%.0f MiB", card.MemoryGuard.EstimatedKVDeltaMiB),
				})).FontSize(10.5).TextColor(ex.TextSubtle)
			})
		}
	})
}

func (ctl *Controller) viewJuryAndShieldSheets(c *ui.Context) {
	ctl.mu.Lock()
	wantShield := ctl.jury.shieldOpen
	wantRunner := ctl.jury.runnerOpen
	ctl.mu.Unlock()

	ctl.jury.shieldSheetOpen = wantShield
	mobile.Sheet(c, &ctl.jury.shieldSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.72, 0.92},
		Label:   i18n.T("privacy.shield_sheet_title"),
	}, func() {
		ctl.ViewDraftGuardDualContent(c, true)
	})
	if wantShield && !ctl.jury.shieldSheetOpen {
		ctl.mu.Lock()
		ctl.jury.shieldOpen = false
		ctl.jury.shieldResult = nil
		ctl.mu.Unlock()
	}

	ctl.jury.runnerSheetOpen = wantRunner
	mobile.Sheet(c, &ctl.jury.runnerSheetOpen, mobile.SheetOptions{
		Detents: []float32{0.88, 0.96},
		Label:   i18n.T("jury.sheet_title"),
	}, func() {
		ctl.ViewJuryRunnerContent(c, true)
	})
	if wantRunner && !ctl.jury.runnerSheetOpen {
		ctl.mu.Lock()
		ctl.jury.runnerOpen = false
		if ctl.jury.reqCancel != nil {
			ctl.jury.reqCancel()
			ctl.jury.reqCancel = nil
		}
		ctl.jury.running = false
		ctl.mu.Unlock()
	}
}

// ViewDraftGuardDualContent renders the DraftGuard dual-view Original vs Masked preview.
func (ctl *Controller) ViewDraftGuardDualContent(c *ui.Context, showClose bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	ctl.mu.Lock()
	roomID := ctl.jury.shieldRoomID
	res := ctl.jury.shieldResult
	ctl.mu.Unlock()

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Row(c).FillWidth().Padding(12, 16, 10, 16).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
					ui.Text(c, i18n.T("privacy.shield_sheet_title")).FontSize(18).Bold().TextColor(t.Text).MaxLines(1)
					ui.Text(c, i18n.T("privacy.shield_sheet_sub")).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
				})
				if showClose {
					cls := components.CompactIconButton(c, i18n.T("common.close"), theme.IconClose, false)
					if cls.Clicked() {
						ctl.jury.shieldSheetOpen = false
						ctl.mu.Lock()
						ctl.jury.shieldOpen = false
						ctl.jury.shieldResult = nil
						ctl.mu.Unlock()
					}
				}
			})
		})
		ui.Divider(c)

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).TrackScroll(&ctl.jury.shieldScroll).Children(func() {
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(14, 16, 28, 16).Gap(12).Children(func() {
					if res == nil || strings.TrimSpace(res.Original) == "" {
						components.EmptyState(c, theme.IconShield, i18n.T("privacy.shield_empty_title"),
							i18n.T("privacy.shield_empty_body"), "", nil)
						return
					}

					if len(res.Findings) == 0 {
						components.StatusBanner(c, components.ToneSuccess, i18n.T("privacy.shield_clean_msg"), "", nil)
					} else {
						tone := components.ToneDanger
						if res.WarnOnly {
							tone = components.ToneWarning
						}
						components.StatusBanner(c, tone, i18n.Tf("privacy.shield_found_msg", map[string]any{
							"count": len(res.Findings),
						}), "", nil)
						ui.Row(c).FillWidth().Wrap().Gap(6).Children(func() {
							for i, f := range res.Findings {
								components.StatusPill(c.Key(fmt.Sprintf("sf_%d", i)), fmt.Sprintf("%s · %s", f.Label, f.Masked), tone)
							}
						})
					}

					// Dual view: side-by-side on foldables (GridColumns >= 2), stacked on phones.
					renderPane := func(title, badge string, tone components.Tone, body string, bg, bdr ui.Color) {
						ui.Column(c).FillWidth().Padding(12, 13).Radius(14).Background(bg).Border(1, bdr).Gap(6).Children(func() {
							ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
								ui.Text(c, title).FontSize(12).FontWeight(600).TextColor(t.Text).MaxLines(1)
								components.StatusPill(c, badge, tone)
							})
							ui.Text(c, body).FontSize(13).LineHeight(1.45).TextColor(t.Text)
						})
					}

					maskedText := res.Redacted
					if maskedText == "" {
						maskedText = res.Original
					}
					if m.GridColumns >= 2 {
						ui.Row(c).FillWidth().AlignItems(ui.Stretch).Gap(10).Children(func() {
							ui.Column(c).Grow(1).Basis(0).Children(func() {
								renderPane(i18n.T("privacy.dual_local_title"), i18n.T("privacy.dual_local_badge"), components.ToneNeutral, res.Original, t.Surface, ex.SubtleBorder)
							})
							ui.Column(c).Grow(1).Basis(0).Children(func() {
								renderPane(i18n.T("privacy.dual_cloud_title"), i18n.T("privacy.dual_cloud_badge"), components.ToneSuccess, maskedText, ex.OKTint, t.Success.Alpha(0.32))
							})
						})
					} else {
						renderPane(i18n.T("privacy.dual_local_title"), i18n.T("privacy.dual_local_badge"), components.ToneNeutral, res.Original, t.Surface, ex.SubtleBorder)
						renderPane(i18n.T("privacy.dual_cloud_title"), i18n.T("privacy.dual_cloud_badge"), components.ToneSuccess, maskedText, ex.OKTint, t.Success.Alpha(0.32))
					}

					if len(res.Findings) > 0 && roomID != "" {
						applyBtn := components.PrimaryTouchButton(c, i18n.T("chat.edge_redact_btn"), false)
						applyBtn.FillWidth()
						if applyBtn.Clicked() {
							components.HapticSuccess()
							ctl.store.SetDraft(roomID, maskedText)
							ctl.mu.Lock()
							delete(ctl.draftGuard, roomID)
							delete(ctl.secretOverride, roomID)
							ctl.jury.shieldOpen = false
							ctl.jury.shieldResult = nil
							ctl.mu.Unlock()
							ctl.jury.shieldSheetOpen = false
							ctl.store.SetStatusMessage(i18n.T("chat.edge_redacted_toast"))
						}
					}

					ui.Text(c, i18n.T("privacy.ram_only_footnote")).FontSize(11).LineHeight(1.38).TextColor(ex.TextSubtle)
				})
			})
		})
	})
}

// ViewJuryRunnerContent renders the /jury multi-persona debate launcher & live preview sheet.
func (ctl *Controller) ViewJuryRunnerContent(c *ui.Context, showClose bool) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	ctl.mu.Lock()
	ctl.jury.initDefaultsLocked()
	guard := ctl.jury.guard
	guardLoading := ctl.jury.guardLoading
	running := ctl.jury.running
	posting := ctl.jury.posting
	minJurorHint := ctl.jury.minJurorHint
	errMsg := ctl.jury.errMsg
	preview := ctl.jury.previewCard
	hybrid := ctl.jury.hybridMode
	selSnap := make(map[string]bool, len(ctl.jury.selectedPresets))
	for k, v := range ctl.jury.selectedPresets {
		selSnap[k] = v
	}
	ctl.mu.Unlock()

	ui.Column(c).Fill().Background(t.Background).Children(func() {
		layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
			ui.Row(c).FillWidth().Padding(12, 16, 10, 16).AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
				ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
					ui.Text(c, i18n.T("jury.sheet_title")).FontSize(18).Bold().TextColor(t.Text).MaxLines(1)
					ui.Text(c, i18n.T("jury.sheet_sub")).FontSize(12).TextColor(t.TextMuted).MaxLines(1)
				})
				if showClose {
					cls := components.CompactIconButton(c, i18n.T("common.close"), theme.IconClose, false)
					if cls.Clicked() {
						ctl.jury.runnerSheetOpen = false
						ctl.mu.Lock()
						ctl.jury.runnerOpen = false
						if ctl.jury.reqCancel != nil {
							ctl.jury.reqCancel()
							ctl.jury.reqCancel = nil
						}
						ctl.jury.running = false
						ctl.mu.Unlock()
					}
				}
			})
		})
		ui.Divider(c)

		ui.Scroll(c).FillWidth().Grow(1).Basis(0).TrackScroll(&ctl.jury.runnerScroll).Children(func() {
			layout.ReadableWrap(c, m.ReadableMaxWidth, func() {
				ui.Column(c).FillWidth().Padding(14, 16, 32, 16).Gap(12).Children(func() {
					// 24 GB Unified-Memory Guard live status banner.
					if guard != nil {
						hostGB := guard.HostTotalMemoryBytes / (1024 * 1024 * 1024)
						gTone := components.ToneInfo
						gBg := ex.MutedBg
						gBdr := ex.SubtleBorder
						if guard.Constrained24GB {
							gTone = components.ToneWarning
							gBg = ex.WarnTint
							gBdr = t.Warning.Alpha(0.32)
						}
						ui.Column(c).FillWidth().Padding(10, 12).Radius(12).Background(gBg).Border(1, gBdr).Gap(5).Children(func() {
							ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(6).Children(func() {
								components.StatusDotPill(c, i18n.Tf("jury.guard_badge", map[string]any{"gb": hostGB}), gTone)
								ui.Text(c, i18n.Tf("jury.guard_active_ratio", map[string]any{
									"active": guard.ActiveDebates,
									"max":    guard.MaxActiveDebates,
									"conc":   guard.MaxConcurrency,
								})).FontSize(11).TextColor(t.TextMuted).MaxLines(1)
							})
							if guard.Constrained24GB {
								ui.Text(c, i18n.Tf("jury.guard_24gb_hint", map[string]any{
									"kv": fmt.Sprintf("%.0f MiB", guard.EstimatedKVBudgetCeilingMiB),
								})).FontSize(11.5).LineHeight(1.36).TextColor(t.TextMuted)
							}
						})
					} else if guardLoading {
						ui.Text(c, i18n.T("jury.guard_loading")).FontSize(12).TextColor(t.TextMuted)
					}

					if errMsg != "" {
						components.StatusBanner(c, components.ToneDanger, errMsg, i18n.T("common.dismiss"), func() {
							ctl.mu.Lock()
							ctl.jury.errMsg = ""
							ctl.mu.Unlock()
							ctl.store.Notify()
						})
					}

					// Topic & optional context inputs.
					ui.Column(c).FillWidth().Gap(5).Children(func() {
						ui.Text(c, i18n.T("jury.topic_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						ui.TextInput(c, &ctl.jury.topicDraft).FillWidth().MinHeight(theme.TouchTarget).Radius(12).
							Placeholder(i18n.T("jury.topic_placeholder")).
							Label(i18n.T("jury.topic_label")).
							Disabled(running || posting)
					})
					ui.Column(c).FillWidth().Gap(5).Children(func() {
						ui.Text(c, i18n.T("jury.context_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						ui.TextInput(c, &ctl.jury.contextDraft).FillWidth().MinHeight(theme.TouchTarget).Radius(12).
							Placeholder(i18n.T("jury.context_placeholder")).
							Label(i18n.T("jury.context_label")).
							Disabled(running || posting)
					})

					// Execution topology toggle (multi_local stays blocked under 24 GB guard).
					ui.Column(c).FillWidth().Gap(5).Children(func() {
						ui.Text(c, i18n.T("jury.mode_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						modeIdx := 0
						if hybrid {
							modeIdx = 1
						}
						if components.SegmentedControl(c, &modeIdx,
							i18n.T("jury.mode_single_local"),
							i18n.T("jury.mode_hybrid_cloud")) && !running && !posting {
							ctl.mu.Lock()
							ctl.jury.hybridMode = modeIdx == 1
							ctl.mu.Unlock()
						}
					})

					// 2x2 grid of built-in juror personas (>= 44pt each).
					ui.Column(c).FillWidth().Gap(6).Children(func() {
						ui.Text(c, i18n.T("jury.jurors_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						for rowStart := 0; rowStart < len(builtInJuryPresets); rowStart += 2 {
							ui.Row(c).FillWidth().Gap(8).Children(func() {
								for _, opt := range builtInJuryPresets[rowStart : rowStart+2] {
									active := selSnap[opt.ID]
									bg := t.Surface
									fg := t.Text
									bdr := ex.SubtleBorder
									if active {
										bg = ex.DockActivePill
										fg = ex.DockActiveText
										bdr = ex.DockActivePill
									}
									chip := ui.Row(c.Key("jp_sel_"+opt.ID)).Grow(1).Basis(0).
										MinHeight(theme.TouchTarget).Padding(8, 10).Radius(12).
										Background(bg).Border(1, bdr).
										AlignItems(ui.Center).Justify(ui.Center).Gap(5).
										Role(ui.RoleButton).Label(i18n.T(opt.LabelKey)).Disabled(running || posting)
									chip.Children(func() {
										if active {
											theme.IconBox(c, 13, fg, theme.IconCheck)
										}
										ui.Text(c, i18n.T(opt.LabelKey)).FontSize(12).FontWeight(600).TextColor(fg).MaxLines(1)
									})
									if chip.Clicked() {
										pid := opt.ID
										blockedMin := false
										ctl.mu.Lock()
										if ctl.jury.selectedPresets[pid] {
											selectedCount := 0
											for _, p := range builtInJuryPresets {
												if ctl.jury.selectedPresets[p.ID] {
													selectedCount++
												}
											}
											if selectedCount > api.MinJuryJurors {
												ctl.jury.selectedPresets[pid] = false
												ctl.jury.minJurorHint = false
											} else {
												blockedMin = true
												ctl.jury.minJurorHint = true
											}
										} else {
											ctl.jury.selectedPresets[pid] = true
											ctl.jury.minJurorHint = false
										}
										ctl.mu.Unlock()
										if blockedMin {
											components.HapticWarning()
										} else {
											components.HapticLight()
										}
										ctl.store.Notify()
									}
								}
							})
						}
						if minJurorHint {
							ui.Text(c, i18n.T("jury.err_min_jurors")).FontSize(11.5).FontWeight(500).TextColor(t.Warning).Role(ui.RoleAlert)
						}
					})

					// Run /jury action button + Cancel button while debate is in flight.
					runLbl := i18n.T("jury.run_btn")
					if running {
						runLbl = i18n.T("jury.running_btn")
					}
					ui.Row(c).FillWidth().Gap(8).Children(func() {
						runBtn := components.PrimaryTouchButton(c, runLbl, running || posting || ctl.store.Client() == nil)
						runBtn.Grow(1).Basis(0)
						if runBtn.Clicked() {
							ctl.runJuryDebateAsync()
						}
						if running {
							cancelBtn := components.SecondaryTouchButton(c, i18n.T("common.cancel"), false)
							if cancelBtn.Clicked() {
								components.HapticLight()
								ctl.cancelJuryDebate()
							}
						}
					})

					// Live verdict preview card + single-message Room commit CTA.
					if preview != nil {
						components.InsetDivider(c, 0)
						ui.Text(c, i18n.T("jury.preview_label")).FontSize(12).FontWeight(600).TextColor(t.TextMuted)
						ctl.viewJuryVerdictMessageCard(c, "preview", 0, *preview)

						postLbl := i18n.T("jury.post_card_btn")
						if posting {
							postLbl = i18n.T("common.syncing")
						}
						postBtn := components.PrimaryTouchButton(c, postLbl, posting)
						postBtn.FillWidth()
						if postBtn.Clicked() {
							ctl.postJuryVerdictToRoomAsync()
						}
					}

					ui.Text(c, i18n.T("jury.single_card_footnote")).FontSize(11).LineHeight(1.38).TextColor(ex.TextSubtle)
				})
			})
		})
	})
}

func juryVerdictToneAndLabel(v api.JuryVerdictLabel) (components.Tone, string) {
	switch v {
	case api.JuryVerdictConsensus:
		return components.ToneSuccess, i18n.T("jury.verdict_consensus")
	case api.JuryVerdictSplit:
		return components.ToneDanger, i18n.T("jury.verdict_split")
	default:
		return components.ToneWarning, i18n.T("jury.verdict_caution")
	}
}

func juryLampColor(t *ui.Theme, light api.JuryVoteLight) ui.Color {
	switch light {
	case api.JuryLightGreen:
		return t.Success
	case api.JuryLightAmber:
		return t.Warning
	case api.JuryLightRed:
		return t.Danger
	default:
		return t.TextMuted
	}
}

func juryStanceLabel(s api.JuryVoteStance) string {
	switch s {
	case api.JuryStanceSupport:
		return i18n.T("jury.stance_support")
	case api.JuryStanceCaution:
		return i18n.T("jury.stance_caution")
	case api.JuryStanceOppose:
		return i18n.T("jury.stance_oppose")
	default:
		return i18n.T("jury.stance_abstain")
	}
}

func juryProviderLabel(p api.JuryPersonaProvider) string {
	if p == api.JuryProviderCloud {
		return i18n.T("jury.provider_cloud")
	}
	return i18n.T("jury.provider_local")
}

func juryModeLabel(m api.JuryMode) string {
	switch m {
	case api.JuryModeHybridCloud:
		return i18n.T("jury.mode_hybrid_cloud")
	case api.JuryModeMultiLocal:
		return i18n.T("jury.mode_multi_local")
	default:
		return i18n.T("jury.mode_single_local")
	}
}
