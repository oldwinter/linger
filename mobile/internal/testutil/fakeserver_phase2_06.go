package testutil

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// Phase206ServerState backs fake handlers for #06-A Pinned Live Cards and
// #06-B .linger-agent.zip v1.1 stateless 3-turn sandbox trial chat.
type Phase206ServerState struct {
	Widgets           []api.PinnedWidget
	MaxWidgets        int
	MaxDesktopPinned  int
	NextWidgetSeq     int
	BlockSummaryWord  string
	PreviewBlocked    *api.AgentPackageBlockedResponse
	PreviewRateLimit  int // if >0, return HTTP 429 with Retry-After seconds
	PreviewBusy       bool
	PreviewUnavail    bool
	PreviewCalls      int
	LastPreviewReq    *api.AgentPackagePreviewChatRequest
	CustomPreviewFunc func(manifest api.AgentPackageManifestSummary, messages []api.AgentPackagePreviewMessage) string
}

// Phase206State returns (lazily initializing) the #06-A / #06-B fake server state.
func (f *FakeServer) Phase206State() *Phase206ServerState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.phase206StateLocked()
}

func (f *FakeServer) phase206StateLocked() *Phase206ServerState {
	if f.phase206State == nil {
		f.phase206State = &Phase206ServerState{
			MaxWidgets:       api.DefaultMaxPinnedWidgets,
			MaxDesktopPinned: api.DefaultMaxDesktopPinnedWidgets,
		}
	}
	return f.phase206State
}

// SeedPinnedWidgetFixtures seeds sample secret-free pinned live cards for tests and previews.
func (f *FakeServer) SeedPinnedWidgetFixtures() {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.phase206StateLocked()
	tenantID := f.TenantID
	if tenantID == "" {
		tenantID = "ten_1"
	}
	now := time.Date(2026, 12, 8, 9, 30, 0, 0, time.UTC)
	st.Widgets = []api.PinnedWidget{
		{
			ID:              "pw_release",
			TenantID:        tenantID,
			OwnerActorID:    "actor_me",
			SourceRoomID:    "room_eng",
			SourceMessageID: "msg_card_release",
			Title:           "Release Health · v0.4.2",
			HTMLFragment:    `<div class="card"><h3>Release Health</h3><p>All 12 CI gates passing.</p></div>`,
			SummaryJSON: api.PinnedWidgetSummary{
				Headline: "All 12 CI checks green across iOS, Android, and TLS 1.3 gateway",
				Metrics: []api.PinnedWidgetSummaryMetric{
					{Label: "CI Gates", Value: "12 / 12", Tone: api.PinnedWidgetMetricPositive},
					{Label: "Android First Frame", Value: "1.0s", Tone: api.PinnedWidgetMetricPositive},
					{Label: "Open Alerts", Value: "1", Tone: api.PinnedWidgetMetricWarning},
					{Label: "Crash-Free", Value: "99.9%", Tone: api.PinnedWidgetMetricNeutral},
				},
				UpdatedLabel: "2m ago",
			},
			SizePreset:    api.PinnedWidgetSizeWide,
			DesktopPinned: true,
			CreatedAt:     now.Add(-2 * time.Hour),
			UpdatedAt:     now.Add(-2 * time.Minute),
		},
		{
			ID:              "pw_savings",
			TenantID:        tenantID,
			OwnerActorID:    "actor_me",
			SourceRoomID:    "room_ops",
			SourceMessageID: "msg_card_savings",
			Title:           "Local Model Budget",
			HTMLFragment:    `<div>oMLX Qwen3 routed 74% locally.</div>`,
			SummaryJSON: api.PinnedWidgetSummary{
				Headline: "74% of overnight turns stayed on local unified memory",
				Metrics: []api.PinnedWidgetSummaryMetric{
					{Label: "Local Share", Value: "74%", Tone: api.PinnedWidgetMetricPositive},
					{Label: "Peak RAM", Value: "14.2 GB", Tone: api.PinnedWidgetMetricNeutral},
				},
				UpdatedLabel: "11m ago",
			},
			SizePreset:    api.PinnedWidgetSizeMedium,
			DesktopPinned: true,
			CreatedAt:     now.Add(-5 * time.Hour),
			UpdatedAt:     now.Add(-11 * time.Minute),
		},
		{
			ID:              "pw_queue",
			TenantID:        tenantID,
			OwnerActorID:    "actor_me",
			SourceRoomID:    "room_eng",
			SourceMessageID: "msg_card_queue",
			Title:           "Approval SLA",
			HTMLFragment:    `<div>Median wait 48s.</div>`,
			SummaryJSON: api.PinnedWidgetSummary{
				Headline: "2 low-risk reviews pending sign-off",
				Metrics: []api.PinnedWidgetSummaryMetric{
					{Label: "Waiting", Value: "2", Tone: api.PinnedWidgetMetricWarning},
					{Label: "Median", Value: "48s", Tone: api.PinnedWidgetMetricPositive},
				},
				UpdatedLabel: "18m ago",
			},
			SizePreset:    api.PinnedWidgetSizeCompact,
			DesktopPinned: false,
			CreatedAt:     now.Add(-8 * time.Hour),
			UpdatedAt:     now.Add(-18 * time.Minute),
		},
	}
	st.NextWidgetSeq = 3
}

func (f *FakeServer) handlePhase206Routes(w http.ResponseWriter, r *http.Request) bool {
	if !strings.HasPrefix(r.URL.Path, "/v0/tenants/") {
		return false
	}
	rest := strings.TrimPrefix(r.URL.Path, "/v0/tenants/")
	tenantID, tail, ok := strings.Cut(rest, "/")
	if !ok || tenantID == "" {
		return false
	}

	switch {
	case tail == "pinned-widgets" && r.Method == http.MethodGet:
		f.handleListPinnedWidgets(w, tenantID)
		return true
	case tail == "pinned-widgets" && r.Method == http.MethodPost:
		f.handleCreatePinnedWidget(w, r, tenantID)
		return true
	case strings.HasPrefix(tail, "pinned-widgets/") && !strings.Contains(strings.TrimPrefix(tail, "pinned-widgets/"), "/"):
		widgetID := strings.TrimPrefix(tail, "pinned-widgets/")
		switch r.Method {
		case http.MethodPatch:
			f.handleUpdatePinnedWidget(w, r, tenantID, widgetID)
			return true
		case http.MethodDelete:
			f.handleDeletePinnedWidget(w, tenantID, widgetID)
			return true
		}
	case tail == "agents/package-preview-chat" && r.Method == http.MethodPost:
		f.handleAgentPackagePreviewChat(w, r, tenantID)
		return true
	}
	return false
}

func (f *FakeServer) handleListPinnedWidgets(w http.ResponseWriter, _ string) {
	f.mu.Lock()
	st := f.phase206StateLocked()
	items := append([]api.PinnedWidget(nil), st.Widgets...)
	if items == nil {
		items = []api.PinnedWidget{}
	}
	desktopCount := 0
	for _, it := range items {
		if it.DesktopPinned {
			desktopCount++
		}
	}
	resp := api.PinnedWidgetListResponse{
		Items:              items,
		MaxWidgets:         st.MaxWidgets,
		MaxDesktopPinned:   st.MaxDesktopPinned,
		DesktopPinnedCount: desktopCount,
	}
	f.mu.Unlock()
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	writeJSON(w, http.StatusOK, resp)
}

func (f *FakeServer) handleCreatePinnedWidget(w http.ResponseWriter, r *http.Request, tenantID string) {
	var req api.CreatePinnedWidgetRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Pinned widget request body is invalid")
		return
	}
	if strings.TrimSpace(req.SourceRoomID) == "" || strings.TrimSpace(req.SourceMessageID) == "" ||
		strings.TrimSpace(req.Title) == "" || strings.TrimSpace(req.HTMLFragment) == "" {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Missing required pinned widget fields")
		return
	}
	if len(req.HTMLFragment) > api.MaxPinnedWidgetHTMLBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "html_fragment exceeds 128 KiB")
		return
	}

	f.mu.Lock()
	st := f.phase206StateLocked()
	if st.BlockSummaryWord != "" && req.SummaryJSON != nil && strings.Contains(req.SummaryJSON.Headline, st.BlockSummaryWord) {
		f.mu.Unlock()
		writeJSONError(w, http.StatusUnprocessableEntity, "SENSITIVE_SUMMARY_BLOCKED", "summary_json must not contain secrets")
		return
	}
	if len(st.Widgets) >= st.MaxWidgets {
		f.mu.Unlock()
		writeJSONError(w, http.StatusConflict, "PINNED_WIDGET_LIMIT_REACHED", "Maximum pinned live cards reached")
		return
	}
	wantDesktop := req.DesktopPinned != nil && *req.DesktopPinned
	desktopCount := 0
	for _, it := range st.Widgets {
		if it.DesktopPinned {
			desktopCount++
		}
	}
	if wantDesktop && desktopCount >= st.MaxDesktopPinned {
		f.mu.Unlock()
		writeJSONError(w, http.StatusConflict, "DESKTOP_PIN_LIMIT_REACHED", "Maximum desktop floating live cards reached")
		return
	}
	preset := api.PinnedWidgetSizeMedium
	if req.SizePreset != nil {
		preset = api.NormalizePinnedWidgetSizePreset(*req.SizePreset)
	}
	var summary api.PinnedWidgetSummary
	if req.SummaryJSON != nil {
		summary = *req.SummaryJSON
	}
	st.NextWidgetSeq++
	now := time.Now().UTC()
	created := api.PinnedWidget{
		ID:              fmt.Sprintf("pw_%d", st.NextWidgetSeq),
		TenantID:        tenantID,
		OwnerActorID:    "actor_me",
		SourceRoomID:    req.SourceRoomID,
		SourceMessageID: req.SourceMessageID,
		Title:           strings.TrimSpace(req.Title),
		HTMLFragment:    req.HTMLFragment,
		SummaryJSON:     summary,
		SizePreset:      preset,
		DesktopPinned:   wantDesktop,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	st.Widgets = append([]api.PinnedWidget{created}, st.Widgets...)
	f.mu.Unlock()

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	writeJSON(w, http.StatusCreated, created)
}

func (f *FakeServer) handleUpdatePinnedWidget(w http.ResponseWriter, r *http.Request, _ string, widgetID string) {
	var req api.UpdatePinnedWidgetRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid update payload")
		return
	}

	f.mu.Lock()
	st := f.phase206StateLocked()
	idx := -1
	desktopCount := 0
	for i, it := range st.Widgets {
		if it.DesktopPinned {
			desktopCount++
		}
		if it.ID == widgetID {
			idx = i
		}
	}
	if idx < 0 {
		f.mu.Unlock()
		writeJSONError(w, http.StatusNotFound, "PINNED_WIDGET_NOT_FOUND", "Pinned widget was not found")
		return
	}
	if st.BlockSummaryWord != "" && req.SummaryJSON != nil && strings.Contains(req.SummaryJSON.Headline, st.BlockSummaryWord) {
		f.mu.Unlock()
		writeJSONError(w, http.StatusUnprocessableEntity, "SENSITIVE_SUMMARY_BLOCKED", "summary_json must not contain secrets")
		return
	}
	cur := st.Widgets[idx]
	if req.DesktopPinned != nil && *req.DesktopPinned && !cur.DesktopPinned && desktopCount >= st.MaxDesktopPinned {
		f.mu.Unlock()
		writeJSONError(w, http.StatusConflict, "DESKTOP_PIN_LIMIT_REACHED", "You can pin at most 3 floating live cards on Desktop")
		return
	}
	if req.Title != nil {
		cur.Title = strings.TrimSpace(*req.Title)
	}
	if req.SizePreset != nil {
		cur.SizePreset = api.NormalizePinnedWidgetSizePreset(*req.SizePreset)
	}
	if req.DesktopPinned != nil {
		cur.DesktopPinned = *req.DesktopPinned
	}
	if req.SummaryJSON != nil {
		cur.SummaryJSON = *req.SummaryJSON
	}
	cur.UpdatedAt = time.Now().UTC()
	st.Widgets[idx] = cur
	f.mu.Unlock()

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	writeJSON(w, http.StatusOK, cur)
}

func (f *FakeServer) handleDeletePinnedWidget(w http.ResponseWriter, _ string, widgetID string) {
	f.mu.Lock()
	st := f.phase206StateLocked()
	idx := -1
	for i, it := range st.Widgets {
		if it.ID == widgetID {
			idx = i
			break
		}
	}
	if idx < 0 {
		f.mu.Unlock()
		writeJSONError(w, http.StatusNotFound, "PINNED_WIDGET_NOT_FOUND", "Pinned widget was not found")
		return
	}
	st.Widgets = append(st.Widgets[:idx], st.Widgets[idx+1:]...)
	f.mu.Unlock()
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusNoContent)
}

func (f *FakeServer) handleAgentPackagePreviewChat(w http.ResponseWriter, r *http.Request, _ string) {
	var req api.AgentPackagePreviewChatRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid preview chat request")
		return
	}

	f.mu.Lock()
	st := f.phase206StateLocked()
	st.PreviewCalls++
	cpReq := req
	cpReq.Messages = append([]api.AgentPackagePreviewMessage(nil), req.Messages...)
	st.LastPreviewReq = &cpReq
	unavail := st.PreviewUnavail
	busy := st.PreviewBusy
	rateLimit := st.PreviewRateLimit
	var blocked *api.AgentPackageBlockedResponse
	if st.PreviewBlocked != nil {
		bcp := *st.PreviewBlocked
		blocked = &bcp
	}
	customFn := st.CustomPreviewFunc
	f.mu.Unlock()

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	if unavail {
		writeJSONError(w, http.StatusServiceUnavailable, "PREVIEW_MODEL_UNAVAILABLE", "Local sandbox preview model is unavailable")
		return
	}
	if busy {
		w.Header().Set("Retry-After", "3")
		writeJSONError(w, http.StatusTooManyRequests, "PREVIEW_BUSY", "Sandbox preview is busy")
		return
	}
	if rateLimit > 0 {
		w.Header().Set("Retry-After", fmt.Sprintf("%d", rateLimit))
		writeJSONError(w, http.StatusTooManyRequests, "PREVIEW_RATE_LIMITED", "Too many sandbox preview requests")
		return
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(req.ArchiveBase64))
	if err != nil || len(raw) == 0 {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "archive_base64 must be valid base64 ZIP bytes")
		return
	}
	if len(raw) > api.MaxAgentPackageArchiveBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "PACKAGE_TOO_LARGE", "Agent package exceeds 16 MiB")
		return
	}
	if blocked != nil {
		writeJSON(w, http.StatusUnprocessableEntity, blocked)
		return
	}
	manifest, err := api.InspectAgentPackageZip(raw)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "INVALID_PACKAGE", err.Error())
		return
	}
	userTurns := 0
	for i, m := range req.Messages {
		wantRole := "user"
		if i%2 == 1 {
			wantRole = "assistant"
		}
		if m.Role != wantRole || strings.TrimSpace(m.Content) == "" {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "messages must alternate user/assistant")
			return
		}
		if m.Role == "user" {
			userTurns++
		}
	}
	if len(req.Messages) == 0 || req.Messages[len(req.Messages)-1].Role != "user" {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "messages must end with user")
		return
	}
	if userTurns > api.MaxAgentPackagePreviewTurns {
		writeJSONError(w, http.StatusBadRequest, "TRIAL_TURN_LIMIT_REACHED", "Sandbox preview is limited to 3 user turns")
		return
	}

	reply := fmt.Sprintf("[%s · sandbox turn %d/3] Echo: %s", manifest.Name, userTurns, req.Messages[len(req.Messages)-1].Content)
	if customFn != nil {
		reply = customFn(manifest, req.Messages)
	}
	writeJSON(w, http.StatusOK, api.AgentPackagePreviewChatResponse{
		ManifestSummary:   manifest,
		Reply:             reply,
		TurnIndex:         userTurns,
		RemainingTurns:    api.MaxAgentPackagePreviewTurns - userTurns,
		MaxTurns:          api.MaxAgentPackagePreviewTurns,
		SandboxGuarantees: []string{"zero_persistence", "zero_tools", "zero_personal_data"},
	})
}
