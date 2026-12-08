package testutil

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// LifeAlchemyServerState backs fake handlers for the 5 #05 Life Waste Alchemy routes.
type LifeAlchemyServerState struct {
	ReferenceDay        string
	SamplePreview       bool
	MaxTickets          int
	Tickets             []api.LifeTicket
	UnmaskedTitles      map[string]string
	UnmaskedHighlights  map[string][]string
	SlowFlashback       *api.LifeSlowFlashback
	UnmaskedFlashback   string
	Undercurrent        api.LifeUndercurrentSummary
	SensitiveWord       string
	LastOverviewRedact  bool
	LastFlashbackAction *api.LifeFlashbackActionRequest
	SavedPocketExcerpts []string
	GenerateCalls       int
}

// LifeAlchemyState lazily returns the #05 fake server state.
func (f *FakeServer) LifeAlchemyState() *LifeAlchemyServerState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.lifeAlchemyStateLocked()
}

func (f *FakeServer) lifeAlchemyStateLocked() *LifeAlchemyServerState {
	if f.lifeAlchemyState == nil {
		f.lifeAlchemyState = &LifeAlchemyServerState{
			ReferenceDay:       "2026-12-08",
			MaxTickets:         36,
			UnmaskedTitles:     map[string]string{},
			UnmaskedHighlights: map[string][]string{},
			Undercurrent: api.LifeUndercurrentSummary{
				Status:       api.LifeUndercurrentStatusCollecting,
				EvidenceDays: 0,
				RequiredDays: api.LifeUndercurrentRequiredDays,
			},
		}
	}
	return f.lifeAlchemyState
}

// SeedLifeAlchemyFixtures populates rich, secret-free archival monthly stubs,
// one cross-time slow flashback, and a surfaced 14-day undercurrent experiment.
func (f *FakeServer) SeedLifeAlchemyFixtures() {
	f.mu.Lock()
	defer f.mu.Unlock()
	tenantID := f.TenantID
	if tenantID == "" {
		tenantID = "ten_1"
	}
	st := f.lifeAlchemyStateLocked()
	st.ReferenceDay = "2026-12-08"
	st.SamplePreview = false
	st.MaxTickets = 36
	st.SensitiveWord = "sk-live-"
	st.Tickets = []api.LifeTicket{
		{
			ID:            "lt_2026_12",
			TenantID:      tenantID,
			OwnerActorID:  "actor_me",
			MonthKey:      "2026-12",
			SerialNo:      "LX-202612-01",
			Title:         "Steady closure · 2026-12",
			RedactedTitle: "Steady closure · 2026-12",
			Subtitle:      "18 finished items across 19 recorded days.",
			StampKind:     api.LifeTicketStampCompass,
			StatsJSON: api.LifeTicketStats{
				ActiveDays:    19,
				DailyReports:  14,
				WeeklyReports: 2,
				PocketNotes:   23,
				Meetings:      7,
				TasksResolved: 12,
				TrackingDone:  6,
			},
			Highlights: []api.LifeTicketHighlight{
				{ID: "hl_1", Text: "Wrapped the cross-device release checklist with [person] before midnight.", SourceKind: api.LifeTicketSourceDailyReport, SourceDate: "2026-12-06", SourceRef: "daily:2026-12-06"},
				{ID: "hl_2", Text: "Kept Sunday morning screen-free and finished reading chapter four.", SourceKind: api.LifeTicketSourcePocketNote, SourceDate: "2026-12-04", SourceRef: "pocket:2026-12-04"},
				{ID: "hl_3", Text: "Trimmed recurring sync to [amount] minutes after pairing review.", SourceKind: api.LifeTicketSourceMeeting, SourceDate: "2026-12-02", SourceRef: "meeting:mtg_41"},
			},
			SourceRefs: []api.LifeTicketSourceRef{
				{SourceKind: api.LifeTicketSourceDailyReport, SourceDate: "2026-12-06", SourceRef: "daily:2026-12-06"},
				{SourceKind: api.LifeTicketSourcePocketNote, SourceDate: "2026-12-04", SourceRef: "pocket:2026-12-04"},
				{SourceKind: api.LifeTicketSourceMeeting, SourceDate: "2026-12-02", SourceRef: "meeting:mtg_41"},
			},
			RedactionCount: 2,
			FlippedNote:    "Slow mornings made the heavy ship week feel strangely calm.",
			IsSample:       false,
			Redacted:       true,
			GeneratedAt:    "2026-12-08T01:15:00Z",
			UpdatedAt:      "2026-12-08T01:15:00Z",
		},
		{
			ID:            "lt_2026_11",
			TenantID:      tenantID,
			OwnerActorID:  "actor_me",
			MonthKey:      "2026-11",
			SerialNo:      "LX-202611-02",
			Title:         "Margin notes · 2026-11",
			RedactedTitle: "Margin notes · 2026-11",
			Subtitle:      "31 Pocket Notes gathered over 22 days.",
			StampKind:     api.LifeTicketStampLantern,
			StatsJSON: api.LifeTicketStats{
				ActiveDays:    22,
				DailyReports:  18,
				WeeklyReports: 4,
				PocketNotes:   31,
				Meetings:      9,
				TasksResolved: 8,
				TrackingDone:  4,
			},
			Highlights: []api.LifeTicketHighlight{
				{ID: "hl_4", Text: "Sketched the quieter ceramic dock layout during the train ride home.", SourceKind: api.LifeTicketSourcePocketNote, SourceDate: "2026-11-21", SourceRef: "pocket:2026-11-21"},
				{ID: "hl_5", Text: "Closed three lingering latency issues with [domain] telemetry.", SourceKind: api.LifeTicketSourceWorkItem, SourceDate: "2026-11-12", SourceRef: "work:wi_108"},
			},
			SourceRefs: []api.LifeTicketSourceRef{
				{SourceKind: api.LifeTicketSourcePocketNote, SourceDate: "2026-11-21", SourceRef: "pocket:2026-11-21"},
				{SourceKind: api.LifeTicketSourceWorkItem, SourceDate: "2026-11-12", SourceRef: "work:wi_108"},
			},
			RedactionCount: 1,
			FlippedNote:    "",
			IsSample:       false,
			Redacted:       true,
			GeneratedAt:    "2026-12-01T08:00:00Z",
			UpdatedAt:      "2026-12-01T08:00:00Z",
		},
	}
	st.UnmaskedHighlights = map[string][]string{
		"lt_2026_12": {
			"Wrapped the cross-device release checklist with Alex before midnight.",
			"Kept Sunday morning screen-free and finished reading chapter four.",
			"Trimmed recurring sync to 25 minutes after pairing review.",
		},
	}
	st.SlowFlashback = &api.LifeSlowFlashback{
		SourceRef:      "pocket:2026-09-08",
		SourceKind:     api.LifeTicketSourcePocketNote,
		SourceDate:     "2026-09-08",
		DistanceKind:   api.LifeFlashbackDistanceThreeMonths,
		DaysAgo:        91,
		Title:          "Autumn rain note",
		Excerpt:        "Walked home from [person] studio without headphones and noticed the best architecture fixes showed up after closing the laptop.",
		Redacted:       true,
		RedactionCount: 1,
	}
	st.UnmaskedFlashback = "Walked home from Ming studio without headphones and noticed the best architecture fixes showed up after closing the laptop."
	st.Undercurrent = api.LifeUndercurrentSummary{
		Status:       api.LifeUndercurrentStatusSurfaced,
		EvidenceDays: 16,
		RequiredDays: 14,
		Experiment: &api.LifeUndercurrentExperiment{
			ID:              "lue_morning_notes",
			PatternKey:      "quiet_morning_pocket_notes",
			Title:           "Quiet morning notes before noon",
			Hypothesis:      "Days that start with one short Pocket Note before the first meeting tend to finish with fewer open follow-ups.",
			EvidenceSummary: "Observed across 16 distinct active days (strongest on Tue–Thu mornings).",
			EvidenceDays:    16,
			RequiredDays:    14,
			Status:          api.LifeUndercurrentStatusSurfaced,
			Signal: api.LifeUndercurrentSignal{
				Metric:       "morning_note_closure_ratio",
				RequiredDays: 14,
				EvidenceDays: 16,
				Ratio:        0.72,
				PeakLabel:    "Tue–Thu · 08:30–10:30",
			},
			UpdatedAt: "2026-12-08T01:00:00Z",
		},
	}
}

func (f *FakeServer) handlePhase205Routes(w http.ResponseWriter, r *http.Request) bool {
	if !strings.HasPrefix(r.URL.Path, "/v0/tenants/") {
		return false
	}
	rest := strings.TrimPrefix(r.URL.Path, "/v0/tenants/")
	slash := strings.IndexByte(rest, '/')
	if slash <= 0 {
		return false
	}
	tenantID := rest[:slash]
	sub := rest[slash:]
	if !strings.HasPrefix(sub, "/life-alchemy/") {
		return false
	}
	if !f.authorized(r) {
		writeJSONError(w, http.StatusUnauthorized, "UNAUTHENTICATED", "authentication is invalid or expired")
		return true
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	f.mu.Lock()
	defer f.mu.Unlock()
	if f.TenantID != "" && tenantID != f.TenantID {
		writeJSONError(w, http.StatusNotFound, "TENANT_NOT_FOUND", "tenant membership was not found")
		return true
	}
	st := f.lifeAlchemyStateLocked()

	switch {
	case sub == "/life-alchemy/overview" && r.Method == http.MethodGet:
		redact := true
		if raw := strings.TrimSpace(r.URL.Query().Get("redact")); raw != "" {
			parsed, err := strconv.ParseBool(raw)
			if err != nil {
				writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid redact query flag")
				return true
			}
			redact = parsed
		}
		months := api.DefaultLifeAlchemyMonths
		if raw := strings.TrimSpace(r.URL.Query().Get("months")); raw != "" {
			parsed, err := strconv.Atoi(raw)
			if err != nil || parsed < 1 || parsed > api.MaxLifeAlchemyMonths {
				writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid months query parameter")
				return true
			}
			months = parsed
		}
		st.LastOverviewRedact = redact
		tickets := make([]api.LifeTicket, 0, min(len(st.Tickets), months))
		for i := 0; i < len(st.Tickets) && i < months; i++ {
			tickets = append(tickets, projectLifeTicket(st, st.Tickets[i], redact))
		}
		var fb *api.LifeSlowFlashback
		if st.SlowFlashback != nil {
			cp := *st.SlowFlashback
			cp.Redacted = redact
			if !redact && st.UnmaskedFlashback != "" {
				cp.Excerpt = st.UnmaskedFlashback
				cp.RedactionCount = 0
			}
			fb = &cp
		}
		uc := st.Undercurrent
		if uc.Experiment != nil {
			ecp := *uc.Experiment
			uc.Experiment = &ecp
		}
		writeJSON(w, http.StatusOK, api.LifeAlchemyOverviewResponse{
			ReferenceDay:  st.ReferenceDay,
			Redacted:      redact,
			SamplePreview: st.SamplePreview,
			MaxTickets:    st.MaxTickets,
			Tickets:       tickets,
			SlowFlashback: fb,
			Undercurrent:  uc,
		})
		return true

	case sub == "/life-alchemy/tickets/generate" && r.Method == http.MethodPost:
		var req api.GenerateLifeTicketRequest
		if r.Body != nil && r.ContentLength != 0 {
			dec := json.NewDecoder(r.Body)
			dec.DisallowUnknownFields()
			if err := dec.Decode(&req); err != nil {
				writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid generate request body")
				return true
			}
		}
		monthKey := "2026-12"
		if req.MonthKey != nil && strings.TrimSpace(*req.MonthKey) != "" {
			monthKey = strings.TrimSpace(*req.MonthKey)
		}
		redact := true
		if req.Redact != nil {
			redact = *req.Redact
		}
		st.GenerateCalls++
		st.SamplePreview = false
		for i := range st.Tickets {
			if st.Tickets[i].MonthKey == monthKey && !st.Tickets[i].IsSample {
				st.Tickets[i].UpdatedAt = "2026-12-08T02:00:00Z"
				writeJSON(w, http.StatusOK, projectLifeTicket(st, st.Tickets[i], redact))
				return true
			}
		}
		created := api.LifeTicket{
			ID:            "lt_" + strings.ReplaceAll(monthKey, "-", "_"),
			TenantID:      tenantID,
			OwnerActorID:  "actor_me",
			MonthKey:      monthKey,
			SerialNo:      fmt.Sprintf("LX-%s-%02d", strings.ReplaceAll(monthKey, "-", ""), len(st.Tickets)+1),
			Title:         "Month receipt · " + monthKey,
			RedactedTitle: "Month receipt · " + monthKey,
			Subtitle:      "6 fragments distilled from 5 recorded days.",
			StampKind:     api.LifeTicketStampSprout,
			StatsJSON:     api.LifeTicketStats{ActiveDays: 5, DailyReports: 3, PocketNotes: 3},
			Highlights: []api.LifeTicketHighlight{
				{ID: "hl_gen_1", Text: "Captured three quiet end-of-day notes.", SourceKind: api.LifeTicketSourcePocketNote, SourceDate: monthKey + "-05", SourceRef: "pocket:" + monthKey + "-05"},
			},
			SourceRefs: []api.LifeTicketSourceRef{
				{SourceKind: api.LifeTicketSourcePocketNote, SourceDate: monthKey + "-05", SourceRef: "pocket:" + monthKey + "-05"},
			},
			Redacted:    redact,
			GeneratedAt: "2026-12-08T02:00:00Z",
			UpdatedAt:   "2026-12-08T02:00:00Z",
		}
		st.Tickets = append([]api.LifeTicket{created}, st.Tickets...)
		writeJSON(w, http.StatusOK, projectLifeTicket(st, created, redact))
		return true

	case strings.HasPrefix(sub, "/life-alchemy/tickets/") && r.Method == http.MethodPatch:
		ticketID := strings.TrimPrefix(sub, "/life-alchemy/tickets/")
		if ticketID == "" || strings.Contains(ticketID, "/") {
			writeJSONError(w, http.StatusNotFound, "LIFE_ALCHEMY_NOT_FOUND", "ticket not found")
			return true
		}
		var req api.UpdateLifeTicketRequest
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid ticket update request")
			return true
		}
		if req.FlippedNote != nil && st.SensitiveWord != "" && strings.Contains(*req.FlippedNote, st.SensitiveWord) {
			writeJSONError(w, http.StatusUnprocessableEntity, "SENSITIVE_INPUT_BLOCKED", "text contains potential secrets")
			return true
		}
		redact := true
		if req.Redact != nil {
			redact = *req.Redact
		}
		for i := range st.Tickets {
			if st.Tickets[i].ID == ticketID && !st.Tickets[i].IsSample {
				if req.FlippedNote != nil {
					st.Tickets[i].FlippedNote = strings.TrimSpace(*req.FlippedNote)
				}
				if req.StampKind != nil {
					st.Tickets[i].StampKind = api.NormalizeLifeTicketStampKind(*req.StampKind)
				}
				st.Tickets[i].UpdatedAt = "2026-12-08T02:05:00Z"
				writeJSON(w, http.StatusOK, projectLifeTicket(st, st.Tickets[i], redact))
				return true
			}
		}
		writeJSONError(w, http.StatusNotFound, "LIFE_ALCHEMY_NOT_FOUND", "ticket not found")
		return true

	case sub == "/life-alchemy/flashback/action" && r.Method == http.MethodPost:
		var req api.LifeFlashbackActionRequest
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid flashback action request")
			return true
		}
		if req.NoteExcerpt != nil && st.SensitiveWord != "" && strings.Contains(*req.NoteExcerpt, st.SensitiveWord) {
			writeJSONError(w, http.StatusUnprocessableEntity, "SENSITIVE_INPUT_BLOCKED", "text contains potential secrets")
			return true
		}
		cp := req
		st.LastFlashbackAction = &cp
		fbDate := st.ReferenceDay
		if req.FlashbackDate != nil && strings.TrimSpace(*req.FlashbackDate) != "" {
			fbDate = strings.TrimSpace(*req.FlashbackDate)
		}
		saved := req.Action == api.LifeFlashbackActionSaveNote
		if saved && req.NoteExcerpt != nil {
			st.SavedPocketExcerpts = append(st.SavedPocketExcerpts, *req.NoteExcerpt)
		}
		if req.Action == api.LifeFlashbackActionSkip {
			st.SlowFlashback = nil
		}
		writeJSON(w, http.StatusOK, api.LifeFlashbackActionResponse{
			SourceRef:     req.SourceRef,
			Action:        req.Action,
			FlashbackDate: fbDate,
			SavedToPocket: saved,
		})
		return true

	case strings.HasPrefix(sub, "/life-alchemy/undercurrents/") && strings.HasSuffix(sub, "/action") && r.Method == http.MethodPost:
		expID := strings.TrimSuffix(strings.TrimPrefix(sub, "/life-alchemy/undercurrents/"), "/action")
		if expID == "" || strings.Contains(expID, "/") {
			writeJSONError(w, http.StatusNotFound, "LIFE_ALCHEMY_NOT_FOUND", "undercurrent experiment not found")
			return true
		}
		var req api.LifeUndercurrentActionRequest
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid undercurrent action request")
			return true
		}
		if req.FeedbackNote != nil && st.SensitiveWord != "" && strings.Contains(*req.FeedbackNote, st.SensitiveWord) {
			writeJSONError(w, http.StatusUnprocessableEntity, "SENSITIVE_INPUT_BLOCKED", "text contains potential secrets")
			return true
		}
		exp := st.Undercurrent.Experiment
		if exp == nil || exp.ID != expID {
			writeJSONError(w, http.StatusNotFound, "LIFE_ALCHEMY_NOT_FOUND", "undercurrent experiment not found")
			return true
		}
		if req.Action == api.LifeUndercurrentActionTry && exp.EvidenceDays < api.LifeUndercurrentRequiredDays {
			writeJSONError(w, http.StatusConflict, "UNDERCURRENT_COLLECTING", "at least 14 evidence days required")
			return true
		}
		switch req.Action {
		case api.LifeUndercurrentActionTry:
			exp.Status = api.LifeUndercurrentStatusTrying
			exp.StartedAt = "2026-12-08T02:10:00Z"
			exp.EndsAt = "2026-12-22T02:10:00Z"
		case api.LifeUndercurrentActionDismiss:
			exp.Status = api.LifeUndercurrentStatusDismissed
		case api.LifeUndercurrentActionMute:
			exp.Status = api.LifeUndercurrentStatusMuted
		default:
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "unsupported undercurrent action")
			return true
		}
		if req.FeedbackNote != nil {
			exp.FeedbackNote = strings.TrimSpace(*req.FeedbackNote)
		}
		st.Undercurrent.Status = exp.Status
		exp.UpdatedAt = "2026-12-08T02:10:00Z"
		writeJSON(w, http.StatusOK, *exp)
		return true
	}

	writeJSONError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "method not allowed")
	return true
}

func projectLifeTicket(st *LifeAlchemyServerState, t api.LifeTicket, redact bool) api.LifeTicket {
	cp := t
	cp.Redacted = redact
	cp.Highlights = append([]api.LifeTicketHighlight(nil), t.Highlights...)
	cp.SourceRefs = append([]api.LifeTicketSourceRef(nil), t.SourceRefs...)
	if !redact {
		if title, ok := st.UnmaskedTitles[t.ID]; ok {
			cp.Title = title
		}
		if lines, ok := st.UnmaskedHighlights[t.ID]; ok {
			for i := range cp.Highlights {
				if i < len(lines) {
					cp.Highlights[i].Text = lines[i]
				}
			}
			cp.RedactionCount = 0
		}
	}
	return cp
}
