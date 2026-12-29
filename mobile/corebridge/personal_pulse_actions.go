package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// --- Personal Pulse v2 CoreBridge DTOs ---

// PersonalPulseBriefDTO is returned by pulse.brief.get.
type PersonalPulseBriefDTO struct {
	Edition        api.PersonalMomentsEditionResponse `json:"edition"`
	Curation       *api.PersonalPulseCuration         `json:"curation,omitempty"`
	CurationLoaded bool                               `json:"curation_loaded"`
	Demo           bool                               `json:"demo,omitempty"`
}

// PersonalPulseSeenDTO is returned by pulse.brief.markSeen.
type PersonalPulseSeenDTO struct {
	LastSeenAt string `json:"last_seen_at"`
	Demo       bool   `json:"demo,omitempty"`
}

// PersonalPulseFeedbackResultDTO is returned by pulse.moment.feedback.
type PersonalPulseFeedbackResultDTO struct {
	Result api.PersonalMomentFeedbackResponse `json:"result"`
	Demo   bool                               `json:"demo,omitempty"`
}

// PersonalPulsePreferencesDTO is returned by pulse.preferences.get and pulse.preferences.update.
type PersonalPulsePreferencesDTO struct {
	Curation api.PersonalPulseCuration `json:"curation"`
	Demo     bool                      `json:"demo,omitempty"`
}

// PersonalPulseIdeaResultDTO is returned by pulse.idea.create.
type PersonalPulseIdeaResultDTO struct {
	Idea api.PersonalIdea `json:"idea"`
	Demo bool             `json:"demo,omitempty"`
}

// --- Dispatch Router ---

func (r *Runtime) dispatchPersonalPulseAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "pulse.brief.get":
		data, code, err := r.handlePulseBriefGet(ctx, payload)
		return data, code, true, err
	case "pulse.brief.markSeen":
		data, code, err := r.handlePulseBriefMarkSeen(ctx)
		return data, code, true, err
	case "pulse.moment.feedback":
		data, code, err := r.handlePulseMomentFeedback(ctx, payload)
		return data, code, true, err
	case "pulse.preferences.get":
		data, code, err := r.handlePulsePreferencesGet(ctx)
		return data, code, true, err
	case "pulse.preferences.update":
		data, code, err := r.handlePulsePreferencesUpdate(ctx, payload)
		return data, code, true, err
	case "pulse.idea.create":
		data, code, err := r.handlePulseIdeaCreate(ctx, payload)
		return data, code, true, err
	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) handlePulseBriefGet(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Category        string `json:"category,omitempty"`
		Day             string `json:"day,omitempty"`
		IncludeHidden   bool   `json:"include_hidden,omitempty"`
		Locale          string `json:"locale,omitempty"`
		Refresh         bool   `json:"refresh,omitempty"`
		TZOffsetMinutes *int   `json:"tz_offset_minutes,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	category := api.PersonalMomentCategory(strings.TrimSpace(p.Category))
	if category != "" && !api.IsValidPersonalMomentCategory(category) {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid pulse category %q", p.Category)
	}
	if d := r.demoRef(); d != nil {
		ed, cur := d.personalPulse().brief(string(category), p.IncludeHidden)
		return PersonalPulseBriefDTO{
			Edition:        ed,
			Curation:       &cur,
			CurationLoaded: true,
			Demo:           true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "loading today's brief")
	if err != nil {
		return nil, code, err
	}

	var (
		wg          sync.WaitGroup
		edition     api.PersonalMomentsEditionResponse
		editionErr  error
		curation    api.PersonalPulseCuration
		curationErr error
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		edition, editionErr = client.GetPersonalMomentsEdition(ctx, tenantID, api.PersonalMomentsEditionOptions{
			Category:        category,
			Day:             p.Day,
			IncludeHidden:   p.IncludeHidden,
			Locale:          p.Locale,
			Refresh:         p.Refresh,
			TZOffsetMinutes: p.TZOffsetMinutes,
		})
	}()
	go func() {
		defer wg.Done()
		curation, curationErr = client.GetPersonalPulseCuration(ctx, tenantID)
	}()
	wg.Wait()

	if editionErr != nil {
		return nil, "", editionErr
	}
	edition.Normalize()
	var curPtr *api.PersonalPulseCuration
	curationLoaded := false
	if curationErr == nil {
		curation.Normalize()
		curPtr = &curation
		curationLoaded = true
	}
	return PersonalPulseBriefDTO{
		Edition:        edition,
		Curation:       curPtr,
		CurationLoaded: curationLoaded,
	}, "", nil
}

func (r *Runtime) handlePulseBriefMarkSeen(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		seenAt := d.personalPulse().markSeen()
		return PersonalPulseSeenDTO{
			LastSeenAt: seenAt,
			Demo:       true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "marking today's brief seen")
	if err != nil {
		return nil, code, err
	}
	res, err := client.MarkPersonalMomentsSeen(ctx, tenantID)
	if err != nil {
		return nil, "", err
	}
	return PersonalPulseSeenDTO{
		LastSeenAt: res.LastSeenAt,
	}, "", nil
}

func (r *Runtime) handlePulseMomentFeedback(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		MomentKey      string   `json:"moment_key"`
		Action         string   `json:"action"`
		SubjectTitle   string   `json:"subject_title,omitempty"`
		MomentKind     string   `json:"moment_kind,omitempty"`
		Note           string   `json:"note,omitempty"`
		PromoteToRule  bool     `json:"promote_to_rule,omitempty"`
		RuleText       string   `json:"rule_text,omitempty"`
		SnoozeHours    int      `json:"snooze_hours,omitempty"`
		Locale         string   `json:"locale,omitempty"`
		TopicSignature string   `json:"topic_signature,omitempty"`
		EntityAnchors  []string `json:"entity_anchors,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	momentKey := strings.TrimSpace(p.MomentKey)
	action := api.PersonalMomentFeedbackAction(strings.TrimSpace(p.Action))
	if momentKey == "" || utf8.RuneCountInString(momentKey) > api.PersonalPulseMomentKeyMaxRunes {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: pulse.moment.feedback requires a valid moment_key")
	}
	if !api.IsValidPersonalMomentFeedbackAction(action) {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported pulse feedback action %q", p.Action)
	}
	if p.SnoozeHours != 0 && (p.SnoozeHours < api.PersonalPulseMinSnoozeHours || p.SnoozeHours > api.PersonalPulseMaxSnoozeHours) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: snooze_hours out of range")
	}

	req := api.PersonalMomentFeedbackRequest{
		MomentKey:      momentKey,
		Action:         action,
		SubjectTitle:   p.SubjectTitle,
		MomentKind:     p.MomentKind,
		Note:           p.Note,
		PromoteToRule:  p.PromoteToRule,
		RuleText:       p.RuleText,
		SnoozeHours:    p.SnoozeHours,
		Locale:         p.Locale,
		TopicSignature: p.TopicSignature,
		EntityAnchors:  p.EntityAnchors,
	}

	if d := r.demoRef(); d != nil {
		res := d.personalPulse().feedback(req)
		return PersonalPulseFeedbackResultDTO{
			Result: res,
			Demo:   true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "recording moment feedback")
	if err != nil {
		return nil, code, err
	}
	res, err := client.RecordPersonalMomentFeedback(ctx, tenantID, req)
	if err != nil {
		return nil, "", err
	}
	return PersonalPulseFeedbackResultDTO{
		Result: res,
	}, "", nil
}

func (r *Runtime) handlePulsePreferencesGet(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		cur := d.personalPulse().getCuration()
		return PersonalPulsePreferencesDTO{
			Curation: cur,
			Demo:     true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "loading brief preferences")
	if err != nil {
		return nil, code, err
	}
	cur, err := client.GetPersonalPulseCuration(ctx, tenantID)
	if err != nil {
		return nil, "", err
	}
	cur.Normalize()
	return PersonalPulsePreferencesDTO{
		Curation: cur,
	}, "", nil
}

func (r *Runtime) handlePulsePreferencesUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p api.UpdatePersonalPulseCurationRequest
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if p.FocusPrompt != nil && utf8.RuneCountInString(strings.TrimSpace(*p.FocusPrompt)) > api.PersonalPulseFocusPromptMaxRunes {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: focus_prompt exceeds maximum length")
	}
	if p.MutedTopics != nil && len(*p.MutedTopics) > api.PersonalPulseMutedTopicsMax {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: too many muted_topics")
	}
	if p.LocalMorningHour != nil && (*p.LocalMorningHour < api.PersonalPulseMinMorningHour || *p.LocalMorningHour > api.PersonalPulseMaxMorningHour) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: local_morning_hour must be between 0 and 23")
	}
	if p.Timezone != nil && (strings.TrimSpace(*p.Timezone) == "" || utf8.RuneCountInString(strings.TrimSpace(*p.Timezone)) > api.PersonalPulseTimezoneMaxRunes) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: invalid timezone")
	}

	if d := r.demoRef(); d != nil {
		cur := d.personalPulse().updateCuration(p)
		return PersonalPulsePreferencesDTO{
			Curation: cur,
			Demo:     true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "updating brief preferences")
	if err != nil {
		return nil, code, err
	}
	cur, err := client.UpdatePersonalPulseCuration(ctx, tenantID, p)
	if err != nil {
		return nil, "", err
	}
	cur.Normalize()
	return PersonalPulsePreferencesDTO{
		Curation: cur,
	}, "", nil
}

func (r *Runtime) handlePulseIdeaCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Title              string   `json:"title"`
		Summary            string   `json:"summary,omitempty"`
		WhyNow             string   `json:"why_now,omitempty"`
		SuggestedFirstStep string   `json:"suggested_first_step,omitempty"`
		Tags               []string `json:"tags,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	title := strings.TrimSpace(p.Title)
	if title == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: pulse.idea.create requires title")
	}
	if utf8.RuneCountInString(title) > api.PersonalPulseIdeaTitleMaxRunes {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: idea title exceeds maximum length")
	}
	if utf8.RuneCountInString(strings.TrimSpace(p.Summary)) > api.PersonalPulseIdeaSummaryMaxRunes {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: idea summary exceeds maximum length")
	}

	req := api.CreatePersonalIdeaRequest{
		Title:              title,
		Summary:            strings.TrimSpace(p.Summary),
		WhyNow:             strings.TrimSpace(p.WhyNow),
		SuggestedFirstStep: strings.TrimSpace(p.SuggestedFirstStep),
		OriginKind:         "manual",
		Tags:               p.Tags,
		SuggestionCategory: "manual",
	}

	if d := r.demoRef(); d != nil {
		idea := d.personalPulse().createIdea(req)
		return PersonalPulseIdeaResultDTO{
			Idea: idea,
			Demo: true,
		}, "", nil
	}
	client, tenantID, code, err := r.requireConnectedTenant(ctx, "saving a quick idea")
	if err != nil {
		return nil, code, err
	}
	idea, err := client.CreatePersonalIdea(ctx, tenantID, req)
	if err != nil {
		return nil, "", err
	}
	idea.Normalize()
	return PersonalPulseIdeaResultDTO{
		Idea: idea,
	}, "", nil
}

// --- Deterministic Demo Personal Pulse v2 State ---
// Owned directly by demoState so demo teardown / disable reclaims all state cleanly.

type personalPulseDemoState struct {
	mu      sync.Mutex
	edition api.PersonalMomentsEditionResponse
	cur     api.PersonalPulseCuration
	ideas   []api.PersonalIdea
	seq     int
}

func (d *demoState) personalPulse() *personalPulseDemoState {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.pulse == nil {
		d.pulse = newPersonalPulseDemoState()
	}
	return d.pulse
}

func newPersonalPulseDemoState() *personalPulseDemoState {
	now := time.Now().UTC()
	return &personalPulseDemoState{
		edition: api.PersonalMomentsEditionResponse{
			EditionSlot:      "morning",
			ReferenceDay:     now.Format("2006-01-02"),
			GeneratedAt:      now.Format(time.RFC3339),
			Headline:         "Three calm highlights from your notes, meetings, and active goals.",
			SummaryNarration: "Your mobile release checklist moved forward overnight, one meeting memo produced a clear follow-up, and your weekly reflections surfaced a helpful reminder.",
			Metrics: api.PersonalMomentsMetrics{
				ActiveGoals:          3,
				LockedContracts:      1,
				VerifiedCheckpoints:  5,
				FreshIdeas:           2,
				CompletedWorkItems:   4,
				ActiveProactiveRules: 2,
			},
			FocusPriorities: []api.PersonalMomentsFocusPriority{
				{
					Rank:        1,
					Kind:        "goal",
					Title:       "Ship Today's Brief on Mobile",
					Subtitle:    "Android & iOS parity check ready",
					StatusLabel: "On track",
				},
			},
			Highlights: []string{
				"Mobile gateway allowlist and Go CoreBridge checks are green.",
				"Design sync distilled 2 UX polish notes for Today's Brief.",
				"1 checkpoint is ready for a quick confirmation.",
			},
			Moments: []api.PersonalMomentItem{
				{
					Key:            "demo_mom_goal_1",
					Category:       "goal_proof",
					Kind:           "checkpoint_ready",
					Title:          "Release checkpoint ready to verify",
					Summary:        "CoreBridge contract parity and mobile build checks passed cleanly overnight.",
					Timestamp:      now.Add(-20 * time.Minute).Format(time.RFC3339),
					SourceLabel:    "Goal progress",
					IsNew:          true,
					PriorityScore:  94,
					TopicSignature: "mobile-release-checkpoint",
					EvidenceRefs: []api.PersonalIdeaEvidenceItem{
						{Label: "Mobile release goal", Kind: "goal", Ref: "goal_demo_1", Date: now.Format("2006-01-02")},
					},
				},
				{
					Key:            "demo_mom_meeting_2",
					Category:       "reflections",
					Kind:           "meeting_digest",
					Title:          "Product review wrapped with two crisp UX decisions",
					Summary:        "Keep 1-tap feedback calm and offer instant undo whenever a topic is quieted for 30 days.",
					Timestamp:      now.Add(-75 * time.Minute).Format(time.RFC3339),
					SourceLabel:    "Meeting notes",
					IsNew:          true,
					PriorityScore:  86,
					TopicSignature: "product-review-ux",
					EvidenceRefs: []api.PersonalIdeaEvidenceItem{
						{Label: "Design sync notes", Kind: "meeting", Ref: "meet_demo_2", Date: now.Format("2006-01-02")},
					},
				},
				{
					Key:            "demo_mom_agent_3",
					Category:       "agent_work",
					Kind:           "work_completed",
					Title:          "Another Me completed the overnight dependency check",
					Summary:        "All local packages verified with zero high-severity advisories.",
					Timestamp:      now.Add(-3 * time.Hour).Format(time.RFC3339),
					SourceLabel:    "Tasks",
					PriorityScore:  75,
					TopicSignature: "overnight-dependency-check",
				},
				{
					Key:            "demo_mom_needs_4",
					Category:       "needs_you",
					Kind:           "goal_drift",
					Title:          "Customer feedback summary is waiting for a quick pick",
					Summary:        "Choose which two customer stories should lead Friday's roadmap digest.",
					Timestamp:      now.Add(-4 * time.Hour).Format(time.RFC3339),
					SourceLabel:    "Pocket Notes",
					PriorityScore:  70,
					TopicSignature: "customer-feedback-stories",
				},
			},
			OverflowMoments: []api.PersonalMomentItem{
				{
					Key:            "demo_mom_overflow_5",
					Category:       "reflections",
					Kind:           "pocket_reflection",
					Title:          "Note from Tuesday: revisit quiet hours copy",
					Summary:        "Shorten morning schedule helper text before public rollout.",
					Timestamp:      now.Add(-18 * time.Hour).Format(time.RFC3339),
					SourceLabel:    "Pocket Notes",
					PriorityScore:  48,
					TopicSignature: "quiet-hours-copy",
				},
			},
			DreamingRules: []api.PersonalMomentsDreamingRule{},
			CuratedCount:  4,
			NewCount:      2,
			Locale:        "en",
			SynthesisMode: "deterministic",
		},
		cur: api.PersonalPulseCuration{
			FocusPrompt:        "Prioritize mobile shipping blockers and customer feedback",
			MutedTopics:        []string{"Daily dependency bumps", "Newsletter roundups"},
			AutoNightlyEnabled: true,
			LocalMorningHour:   8,
			Timezone:           "UTC",
			UpdatedAt:          now.Add(-5 * time.Hour).Format(time.RFC3339),
		},
		ideas: []api.PersonalIdea{},
	}
}

func (s *personalPulseDemoState) brief(category string, includeHidden bool) (api.PersonalMomentsEditionResponse, api.PersonalPulseCuration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ed := s.edition
	filtered := make([]api.PersonalMomentItem, 0, len(s.edition.Moments))
	hidden := 0
	newCount := 0
	for _, item := range s.edition.Moments {
		if category != "" && category != "all" && item.Category != category {
			continue
		}
		isHidden := item.Muted || item.SnoozedUntil != ""
		if isHidden && !includeHidden {
			hidden++
			continue
		}
		if item.IsNew {
			newCount++
		}
		filtered = append(filtered, item)
	}
	overflowFiltered := make([]api.PersonalMomentItem, 0, len(s.edition.OverflowMoments))
	for _, item := range s.edition.OverflowMoments {
		if category != "" && category != "all" && item.Category != category {
			continue
		}
		isHidden := item.Muted || item.SnoozedUntil != ""
		if isHidden && !includeHidden {
			hidden++
			continue
		}
		overflowFiltered = append(overflowFiltered, item)
	}
	ed.Moments = filtered
	ed.HiddenCount = hidden
	ed.NewCount = newCount
	ed.CuratedCount = len(filtered)
	ed.Highlights = append([]string(nil), s.edition.Highlights...)
	ed.FocusPriorities = append([]api.PersonalMomentsFocusPriority(nil), s.edition.FocusPriorities...)
	ed.OverflowMoments = overflowFiltered
	ed.Normalize()

	cur := s.cur
	cur.MutedTopics = append([]string(nil), s.cur.MutedTopics...)
	cur.Normalize()
	return ed, cur
}

func (s *personalPulseDemoState) markSeen() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	nowStr := time.Now().UTC().Format(time.RFC3339)
	s.edition.LastSeenAt = nowStr
	for i := range s.edition.Moments {
		s.edition.Moments[i].IsNew = false
	}
	return nowStr
}

func (s *personalPulseDemoState) feedback(req api.PersonalMomentFeedbackRequest) api.PersonalMomentFeedbackResponse {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	nowStr := now.Format(time.RFC3339)
	var snoozedUntil string
	muted := false
	savedPocket := false
	recordedClue := false

	switch req.Action {
	case api.PersonalMomentFeedbackFollowUpLater:
		hours := req.SnoozeHours
		if hours <= 0 {
			hours = api.PersonalPulseDefaultSnoozeHours
		}
		snoozedUntil = now.Add(time.Duration(hours) * time.Hour).Format(time.RFC3339)
		recordedClue = true
	case api.PersonalMomentFeedbackStaySilent:
		muted = true
		recordedClue = true
	case api.PersonalMomentFeedbackTellSooner:
		recordedClue = true
	case api.PersonalMomentFeedbackKeepNote:
		savedPocket = true
	}

	applyTo := func(items []api.PersonalMomentItem) {
		for i := range items {
			if items[i].Key != req.MomentKey {
				continue
			}
			items[i].FeedbackAction = string(req.Action)
			switch req.Action {
			case api.PersonalMomentFeedbackAcknowledge:
				items[i].Muted = false
				items[i].SnoozedUntil = ""
			case api.PersonalMomentFeedbackFollowUpLater:
				items[i].SnoozedUntil = snoozedUntil
				items[i].Muted = false
			case api.PersonalMomentFeedbackStaySilent:
				items[i].Muted = true
				items[i].SnoozedUntil = ""
			}
		}
	}
	applyTo(s.edition.Moments)
	applyTo(s.edition.OverflowMoments)

	return api.PersonalMomentFeedbackResponse{
		MomentKey:         req.MomentKey,
		Action:            req.Action,
		RecordedClue:      recordedClue,
		SnoozedUntil:      snoozedUntil,
		Muted:             muted,
		SavedToPocketNote: savedPocket,
		UpdatedAt:         nowStr,
	}
}

func (s *personalPulseDemoState) getCuration() api.PersonalPulseCuration {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.cur
	cur.MutedTopics = append([]string(nil), s.cur.MutedTopics...)
	cur.Normalize()
	return cur
}

func (s *personalPulseDemoState) updateCuration(req api.UpdatePersonalPulseCurationRequest) api.PersonalPulseCuration {
	s.mu.Lock()
	defer s.mu.Unlock()
	if req.FocusPrompt != nil {
		s.cur.FocusPrompt = strings.TrimSpace(*req.FocusPrompt)
	}
	if req.MutedTopics != nil {
		cleaned := make([]string, 0, len(*req.MutedTopics))
		seen := make(map[string]struct{}, len(*req.MutedTopics))
		for _, raw := range *req.MutedTopics {
			item := strings.TrimSpace(raw)
			if item == "" {
				continue
			}
			key := strings.ToLower(item)
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			cleaned = append(cleaned, item)
		}
		s.cur.MutedTopics = cleaned
	}
	if req.AutoNightlyEnabled != nil {
		s.cur.AutoNightlyEnabled = *req.AutoNightlyEnabled
	}
	if req.LocalMorningHour != nil {
		s.cur.LocalMorningHour = *req.LocalMorningHour
	}
	if req.Timezone != nil {
		s.cur.Timezone = strings.TrimSpace(*req.Timezone)
	}
	s.cur.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	cur := s.cur
	cur.MutedTopics = append([]string(nil), s.cur.MutedTopics...)
	cur.Normalize()
	return cur
}

func (s *personalPulseDemoState) createIdea(req api.CreatePersonalIdeaRequest) api.PersonalIdea {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq++
	nowStr := time.Now().UTC().Format(time.RFC3339)
	idea := api.PersonalIdea{
		ID:                 fmt.Sprintf("idea_demo_%d", s.seq),
		TenantID:           "ten_demo",
		OwnerActorID:       "act_demo_human",
		OriginKind:         "manual",
		Status:             "fresh",
		Title:              req.Title,
		Summary:            req.Summary,
		WhyNow:             req.WhyNow,
		SuggestedFirstStep: req.SuggestedFirstStep,
		Evidence:           []api.PersonalIdeaEvidenceItem{},
		Tags:               append([]string(nil), req.Tags...),
		Confidence:         80,
		SuggestionCategory: "manual",
		CreatedAt:          nowStr,
		UpdatedAt:          nowStr,
	}
	idea.Normalize()
	s.ideas = append([]api.PersonalIdea{idea}, s.ideas...)
	s.edition.Metrics.FreshIdeas++
	return idea
}
