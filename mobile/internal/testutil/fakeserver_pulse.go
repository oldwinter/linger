package testutil

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// PersonalPulseServerState stores mutable Personal Pulse v2 Today's Brief fixtures for FakeServer.
type PersonalPulseServerState struct {
	Edition         api.PersonalMomentsEditionResponse
	Curation        api.PersonalPulseCuration
	Ideas           []api.PersonalIdea
	Feedbacks       []api.PersonalMomentFeedbackRequest
	SeenCalls       int
	NextIdeaNo      int
	FailCurationGet bool
}

func (f *FakeServer) ensurePersonalPulseStateLocked() *PersonalPulseServerState {
	if f.personalPulseState != nil {
		return f.personalPulseState
	}
	now := time.Now().UTC()
	st := &PersonalPulseServerState{
		Edition: api.PersonalMomentsEditionResponse{
			EditionSlot:      "morning",
			ReferenceDay:     now.Format("2006-01-02"),
			GeneratedAt:      now.Format(time.RFC3339),
			Headline:         "Three calm updates from your notes, meetings, and active goals.",
			SummaryNarration: "Mobile release verification passed, one review awaits your approval, and your Q1 note has a clear next step.",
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
					Title:       "Ship Mobile Personal Pulse v2",
					Subtitle:    "CoreBridge, Android, and iOS parity ready for review",
					StatusLabel: "On track",
				},
			},
			Highlights: []string{
				"Mobile gateway and CoreBridge contract checks are green.",
				"Design review feedback on Today's Brief cards was folded into Pocket Notes.",
				"One approval card is waiting for a quick yes or snooze.",
			},
			Moments: []api.PersonalMomentItem{
				{
					Key:            "mom_goal_release",
					Category:       "goal_proof",
					Kind:           "checkpoint_ready",
					Title:          "Mobile Personal Pulse checkpoint ready to verify",
					Summary:        "Gateway allowlists, Go CoreBridge actions, and offline demo fixtures passed race verification.",
					Timestamp:      now.Add(-25 * time.Minute).Format(time.RFC3339),
					SourceLabel:    "Goal progress",
					IsNew:          true,
					PriorityScore:  95,
					TopicSignature: "mobile-personal-pulse-release",
					EvidenceRefs: []api.PersonalIdeaEvidenceItem{
						{Label: "Wave 3 release checklist", Kind: "goal", Ref: "goal_pulse_1", Date: now.Format("2006-01-02")},
					},
				},
				{
					Key:            "mom_meeting_sync",
					Category:       "reflections",
					Kind:           "meeting_digest",
					Title:          "Weekly product sync distilled two action items",
					Summary:        "Keep Today's Brief calm with at most five primary cards and instant undo on muted topics.",
					Timestamp:      now.Add(-90 * time.Minute).Format(time.RFC3339),
					SourceLabel:    "Meeting notes",
					IsNew:          true,
					PriorityScore:  84,
					TopicSignature: "weekly-product-sync",
				},
				{
					Key:            "mom_agent_digest",
					Category:       "agent_work",
					Kind:           "work_completed",
					Title:          "Another Me wrapped up the morning dependency audit",
					Summary:        "Zero critical advisories found across Go, Kotlin, and Swift packages.",
					Timestamp:      now.Add(-3 * time.Hour).Format(time.RFC3339),
					SourceLabel:    "Tasks",
					PriorityScore:  72,
					TopicSignature: "morning-dependency-audit",
				},
			},
			OverflowMoments: []api.PersonalMomentItem{
				{
					Key:            "mom_overflow_note",
					Category:       "reflections",
					Kind:           "pocket_reflection",
					Title:          "Yesterday's Pocket Note mentioned simplifying onboarding copy",
					Summary:        "Worth revisiting before the next release cut.",
					Timestamp:      now.Add(-14 * time.Hour).Format(time.RFC3339),
					SourceLabel:    "Pocket Notes",
					PriorityScore:  51,
					TopicSignature: "onboarding-copy-polish",
				},
			},
			DreamingRules: []api.PersonalMomentsDreamingRule{},
			CuratedCount:  3,
			NewCount:      2,
			Locale:        "en",
			SynthesisMode: "llm",
		},
		Curation: api.PersonalPulseCuration{
			FocusPrompt:        "Highlight shipping blockers and calm daily reflections",
			MutedTopics:        []string{"Routine CI noise", "Weekly newsletter digests"},
			AutoNightlyEnabled: true,
			LocalMorningHour:   8,
			Timezone:           "UTC",
			UpdatedAt:          now.Add(-6 * time.Hour).Format(time.RFC3339),
		},
		Ideas:      []api.PersonalIdea{},
		NextIdeaNo: 1,
	}
	f.personalPulseState = st
	return st
}

// PersonalPulseState exposes FakeServer's mutable Personal Pulse state for assertions.
func (f *FakeServer) PersonalPulseState() *PersonalPulseServerState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.ensurePersonalPulseStateLocked()
}

func (f *FakeServer) servePersonalPulseRoute(w http.ResponseWriter, r *http.Request) bool {
	prefix := "/v0/tenants/" + f.TenantID + "/personal-pulse/"
	if !strings.HasPrefix(r.URL.Path, prefix) {
		return false
	}
	sub := strings.TrimPrefix(r.URL.Path, prefix)

	switch {
	case sub == "moments" && r.Method == http.MethodGet:
		category := strings.TrimSpace(r.URL.Query().Get("category"))
		includeHidden := r.URL.Query().Get("include_hidden") == "true"

		f.mu.Lock()
		st := f.ensurePersonalPulseStateLocked()
		ed := st.Edition
		filtered := make([]api.PersonalMomentItem, 0, len(st.Edition.Moments))
		hiddenCount := 0
		newCount := 0
		for _, item := range st.Edition.Moments {
			if category != "" && category != "all" && item.Category != category {
				continue
			}
			isHidden := item.Muted || item.SnoozedUntil != ""
			if isHidden && !includeHidden {
				hiddenCount++
				continue
			}
			if item.IsNew {
				newCount++
			}
			filtered = append(filtered, item)
		}
		overflowFiltered := make([]api.PersonalMomentItem, 0, len(st.Edition.OverflowMoments))
		for _, item := range st.Edition.OverflowMoments {
			if category != "" && category != "all" && item.Category != category {
				continue
			}
			isHidden := item.Muted || item.SnoozedUntil != ""
			if isHidden && !includeHidden {
				hiddenCount++
				continue
			}
			overflowFiltered = append(overflowFiltered, item)
		}
		ed.Moments = filtered
		ed.OverflowMoments = overflowFiltered
		ed.HiddenCount = hiddenCount
		ed.NewCount = newCount
		ed.CuratedCount = len(filtered)
		ed.Normalize()
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, ed)
		return true

	case sub == "moments/seen" && r.Method == http.MethodPost:
		nowStr := time.Now().UTC().Format(time.RFC3339)
		f.mu.Lock()
		st := f.ensurePersonalPulseStateLocked()
		st.SeenCalls++
		st.Edition.LastSeenAt = nowStr
		for i := range st.Edition.Moments {
			st.Edition.Moments[i].IsNew = false
		}
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, api.MarkPersonalMomentsSeenResponse{LastSeenAt: nowStr})
		return true

	case sub == "moments/feedback" && r.Method == http.MethodPost:
		var req api.PersonalMomentFeedbackRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.MomentKey) == "" {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid moment feedback payload")
			return true
		}
		if !api.IsValidPersonalMomentFeedbackAction(req.Action) {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid moment feedback action")
			return true
		}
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

		f.mu.Lock()
		st := f.ensurePersonalPulseStateLocked()
		st.Feedbacks = append(st.Feedbacks, req)
		updateMoment := func(items []api.PersonalMomentItem) {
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
		updateMoment(st.Edition.Moments)
		updateMoment(st.Edition.OverflowMoments)
		f.mu.Unlock()

		writeJSON(w, http.StatusOK, api.PersonalMomentFeedbackResponse{
			MomentKey:         req.MomentKey,
			Action:            req.Action,
			RecordedClue:      recordedClue,
			SnoozedUntil:      snoozedUntil,
			Muted:             muted,
			SavedToPocketNote: savedPocket,
			UpdatedAt:         nowStr,
		})
		return true

	case sub == "curation" && r.Method == http.MethodGet:
		f.mu.Lock()
		st := f.ensurePersonalPulseStateLocked()
		failCuration := st.FailCurationGet
		cur := st.Curation
		cur.Normalize()
		f.mu.Unlock()
		if failCuration {
			writeJSONError(w, http.StatusServiceUnavailable, "CURATION_UNAVAILABLE", "curation temporarily unavailable")
			return true
		}
		writeJSON(w, http.StatusOK, cur)
		return true

	case sub == "curation" && r.Method == http.MethodPut:
		var req api.UpdatePersonalPulseCurationRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid curation payload")
			return true
		}
		f.mu.Lock()
		st := f.ensurePersonalPulseStateLocked()
		if req.FocusPrompt != nil {
			st.Curation.FocusPrompt = strings.TrimSpace(*req.FocusPrompt)
		}
		if req.MutedTopics != nil {
			st.Curation.MutedTopics = append([]string(nil), (*req.MutedTopics)...)
		}
		if req.AutoNightlyEnabled != nil {
			st.Curation.AutoNightlyEnabled = *req.AutoNightlyEnabled
		}
		if req.LocalMorningHour != nil {
			st.Curation.LocalMorningHour = *req.LocalMorningHour
		}
		if req.Timezone != nil {
			st.Curation.Timezone = strings.TrimSpace(*req.Timezone)
		}
		st.Curation.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
		cur := st.Curation
		cur.Normalize()
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, cur)
		return true

	case sub == "ideas" && r.Method == http.MethodPost:
		var req api.CreatePersonalIdeaRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Title) == "" {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "idea title is required")
			return true
		}
		nowStr := time.Now().UTC().Format(time.RFC3339)
		f.mu.Lock()
		st := f.ensurePersonalPulseStateLocked()
		id := fmt.Sprintf("idea_%d", st.NextIdeaNo)
		st.NextIdeaNo++
		origin := strings.TrimSpace(req.OriginKind)
		if origin == "" {
			origin = "manual"
		}
		cat := strings.TrimSpace(req.SuggestionCategory)
		if cat == "" {
			cat = "manual"
		}
		idea := api.PersonalIdea{
			ID:                 id,
			TenantID:           f.TenantID,
			OwnerActorID:       "act_human_1",
			OriginKind:         origin,
			Status:             "fresh",
			Title:              strings.TrimSpace(req.Title),
			Summary:            strings.TrimSpace(req.Summary),
			WhyNow:             strings.TrimSpace(req.WhyNow),
			SuggestedFirstStep: strings.TrimSpace(req.SuggestedFirstStep),
			Evidence:           append([]api.PersonalIdeaEvidenceItem(nil), req.Evidence...),
			Tags:               append([]string(nil), req.Tags...),
			Confidence:         75,
			SuggestionCategory: cat,
			RunPrompt:          strings.TrimSpace(req.RunPrompt),
			CreatedAt:          nowStr,
			UpdatedAt:          nowStr,
		}
		idea.Normalize()
		st.Ideas = append([]api.PersonalIdea{idea}, st.Ideas...)
		st.Edition.Metrics.FreshIdeas++
		f.mu.Unlock()
		writeJSON(w, http.StatusCreated, idea)
		return true
	}

	return false
}
