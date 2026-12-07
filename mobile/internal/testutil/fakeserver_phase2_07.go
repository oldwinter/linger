package testutil

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// PrivacyJuryServerState backs fake handlers for the 6 allowlisted #07 routes.
type PrivacyJuryServerState struct {
	ComputerID        string
	Policy            api.PrivacyPolicyState
	GlossaryWire      []map[string]any // intentionally secret-bearing sentinel terms that mobile MUST drop
	SessionAudit      api.PrivacySessionAudit
	PendingDecisions  []api.PendingAirlockDecision
	RoutingPolicies   map[string]api.TaskRoutingPolicy
	Savings           api.SavingsCockpitSnapshot
	Guard             api.JuryMemoryGuardStatus
	ForceBusy         bool
	ForceCloudDown    bool
	SensitiveWord     string
	ResolvedDecisions map[string]api.PrivacyDecisionChoice
	PostedIdempotency map[string]api.PostRoomJuryVerdictResponse
	LastDebateRequest *api.LocalArenaDebateRequest
	DebateCounter     int
}

// PrivacyJuryState lazily returns the #07 fake server state.
func (f *FakeServer) PrivacyJuryState() *PrivacyJuryServerState {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.privacyJuryStateLocked()
}

func (f *FakeServer) privacyJuryStateLocked() *PrivacyJuryServerState {
	if f.privacyJuryState == nil {
		maxModels := 1
		f.privacyJuryState = &PrivacyJuryServerState{
			ComputerID:        "comp_studio_mac",
			ResolvedDecisions: map[string]api.PrivacyDecisionChoice{},
			PostedIdempotency: map[string]api.PostRoomJuryVerdictResponse{},
			SensitiveWord:     "sk-live-",
			Policy: api.PrivacyPolicyState{
				Mode:                   api.PrivacyPolicyModeStandard,
				BlockCategories:        []string{"API_KEY", "PRIVATE_KEY", "CREDIT_CARD"},
				MaxHighRiskBeforeBlock: 2,
				LocalClassifierEnabled: true,
			},
			Guard: api.JuryMemoryGuardStatus{
				HostTotalMemoryBytes:        24 * 1024 * 1024 * 1024,
				Constrained24GB:             true,
				MaxActiveDebates:            1,
				ActiveDebates:               0,
				MaxConcurrency:              2,
				MaxDistinctLocalModels:      &maxModels,
				ActiveLocalModelBytes:       8 * 1024 * 1024 * 1024,
				DefaultMaxTokensPerTurn:     384,
				HardMaxTokensPerTurn:        512,
				DefaultMaxTotalTokens:       4096,
				HardMaxTotalTokens:          6144,
				EstimatedKVBudgetCeilingMiB: 512,
			},
		}
	}
	return f.privacyJuryState
}

// SeedPrivacyJuryFixtures populates realistic #07 Privacy Router, Savings Cockpit,
// 24 GB /jury memory guard, and one committed sample verdict message.
func (f *FakeServer) SeedPrivacyJuryFixtures() {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.privacyJuryStateLocked()
	if len(f.Computers) == 0 {
		f.Computers = []api.LocalComputer{
			{
				ComputerID:  "comp_studio_mac",
				DisplayName: "Studio Mac",
				Status:      "online",
			},
		}
	}
	st.ComputerID = f.Computers[0].ComputerID
	st.GlossaryWire = []map[string]any{
		{"term": "GLOSSARY_SENTINEL_PROJECT_ORION", "category": "CUSTOM_TERM"},
		{"term": "GLOSSARY_SENTINEL_ACME_BANK", "category": "COMPANY"},
		{"term": "GLOSSARY_SENTINEL_VIP_CLIENT", "category": "PERSON"},
	}
	st.SessionAudit = api.PrivacySessionAudit{
		SessionID:       "sess_airlock_01",
		TotalRequests:   148,
		Pseudonymized:   41,
		BlockedCount:    3,
		AllowedCount:    104,
		TotalMasked:     67,
		TotalRehydrated: 64,
		EntityCounts: map[string]int{
			"EMAIL":   24,
			"PERSON":  19,
			"API_KEY": 3,
			"COMPANY": 21,
		},
		LastActivity: "2026-12-08T01:40:00Z",
	}
	st.PendingDecisions = []api.PendingAirlockDecision{
		{
			DecisionID: "pad_01",
			SessionID:  "sess_airlock_01",
			Endpoint:   "cloud/messages",
			Reason:     "Detected API key pattern and client email before cloud escalation.",
			EntityCounts: map[string]int{
				"API_KEY": 1,
				"EMAIL":   2,
			},
			Choices: []api.PrivacyDecisionChoice{
				api.PrivacyDecisionPseudonymize,
				api.PrivacyDecisionFallback,
				api.PrivacyDecisionAbort,
			},
			CreatedAt: "2026-12-08T01:42:00Z",
		},
	}
	st.RoutingPolicies = map[string]api.TaskRoutingPolicy{
		"background_memory": {TaskKind: "background_memory", Tier: "local_only", LatencyBudgetMs: 8000, MinConfidence: 0.7, RequirePrivacyAirlockCloud: true},
		"meeting_notes":     {TaskKind: "meeting_notes", Tier: "local_first_escalate", LatencyBudgetMs: 12000, MinConfidence: 0.75, RequirePrivacyAirlockCloud: true},
		"interactive_chat":  {TaskKind: "interactive_chat", Tier: "cloud_with_airlock", LatencyBudgetMs: 6000, MinConfidence: 0.8, RequirePrivacyAirlockCloud: true},
		"deep_coding":       {TaskKind: "deep_coding", Tier: "cloud_with_airlock", LatencyBudgetMs: 15000, MinConfidence: 0.85, RequirePrivacyAirlockCloud: true},
	}
	st.Savings = api.SavingsCockpitSnapshot{
		MonthKey:             "2026-12",
		ReferenceModelID:     "claude-sonnet-4",
		MonthSavedUSD:        42.80,
		TotalSavedTokens:     1842000,
		LocalOffloadRatioPct: 74.2,
		MonthCloudSpentUSD:   14.90,
		TotalLocalCalls:      312,
		TotalCloudCalls:      108,
		TotalEscalatedCalls:  19,
		PerTask: []api.TaskSavingsBreakdown{
			{TaskKind: "background_memory", LocalCalls: 146, CloudCalls: 0, SavedUSD: 18.40, CloudSpentUSD: 0},
			{TaskKind: "meeting_notes", LocalCalls: 89, CloudCalls: 12, EscalatedCalls: 7, SavedUSD: 14.20, CloudSpentUSD: 2.30},
			{TaskKind: "interactive_chat", LocalCalls: 54, CloudCalls: 62, EscalatedCalls: 8, SavedUSD: 6.90, CloudSpentUSD: 7.40},
			{TaskKind: "deep_coding", LocalCalls: 23, CloudCalls: 34, EscalatedCalls: 4, SavedUSD: 3.30, CloudSpentUSD: 5.20},
		},
		UpdatedAt: "2026-12-08T01:45:00Z",
	}
}

// SampleJuryVerdictCard returns a rich, schema_version=1 JuryVerdictCard fixture.
func SampleJuryVerdictCard(topic string, mode api.JuryMode) api.JuryVerdictCard {
	if strings.TrimSpace(topic) == "" {
		topic = "Should we migrate our offline cache index to hybrid vector search this sprint?"
	}
	if mode == "" {
		mode = api.JuryModeSingleLocal
	}
	activeModel := "qwen3-14b-q4"
	redactedCount := 0
	var cloudProvider api.JuryPersonaProvider = api.JuryProviderLocal
	cloudModel := activeModel
	if mode == api.JuryModeHybridCloud {
		redactedCount = 2
		cloudProvider = api.JuryProviderCloud
		cloudModel = "claude-sonnet-4"
	}
	var airlockPtr *int
	if redactedCount > 0 {
		airlockPtr = &redactedCount
	}
	return api.JuryVerdictCard{
		SchemaVersion: 1,
		DebateID:      "deb_20261208_01",
		Topic:         topic,
		JuryMode:      mode,
		Summary:       "Ship hybrid search behind a reversible preference toggle: recall improves noticeably on short notes while keeping 24 GB unified-memory headroom well inside budget.",
		VerdictLabel:  api.JuryVerdictConsensus,
		Tallies:       api.JuryVerdictTallies{Support: 2, Caution: 1, Oppose: 0, Abstain: 0},
		Jurors: []api.JuryJurorVerdict{
			{
				PersonaID: "pragmatic_architect",
				Name:      "Pragmatic Architect",
				RoleLabel: "Architecture",
				ModelID:   activeModel,
				Provider:  api.JuryProviderLocal,
				Stance:    api.JuryStanceSupport,
				Light:     api.JuryLightGreen,
				Headline:  "Reuses existing SQLite WAL store with bounded 64-dim vectors and zero extra daemon.",
				LatencyMs: 640,
			},
			{
				PersonaID: "sharp_pm",
				Name:      "Sharp PM",
				RoleLabel: "Product",
				ModelID:   cloudModel,
				Provider:  cloudProvider,
				Stance:    api.JuryStanceSupport,
				Light:     api.JuryLightGreen,
				Headline:  "Directly solves bilingual note lookup complaints with minimal onboarding friction.",
				LatencyMs: 820,
			},
			{
				PersonaID: "paranoid_security",
				Name:      "Security Auditor",
				RoleLabel: "Security",
				ModelID:   activeModel,
				Provider:  api.JuryProviderLocal,
				Stance:    api.JuryStanceCaution,
				Light:     api.JuryLightAmber,
				Headline:  "Exclude no-store records (Life Receipts, Airlock glossary) from embedding backfill.",
				LatencyMs: 710,
			},
		},
		Consensus: []string{
			"Keep indexing strictly opt-in and throttle reindex under thermal guard.",
			"Skip all no-store / unredacted records during local vector embedding.",
		},
		Divergences: []api.JuryDivergence{
			{
				Topic: "Rollout default for new mobile installs",
				Positions: []api.JuryDivergencePosition{
					{PersonaID: "sharp_pm", Stance: "Enable automatically after first sync completes."},
					{PersonaID: "paranoid_security", Stance: "Wait until battery & exclusion tests pass on CI."},
				},
			},
		},
		RecommendedNextSteps: []string{
			"Add unit test asserting no-store payloads never enter FTS5 or vector tables.",
			"Ship default-on toggle in beta channel and watch P95 search latency.",
		},
		RoundsCompleted: 2,
		TotalTokens:     1140,
		BudgetExhausted: false,
		ParseMode:       "structured",
		MemoryGuard: api.JuryVerdictMemoryGuard{
			Constrained24GB:          true,
			MaxActiveDebates:         1,
			EffectiveConcurrency:     2,
			ActiveLocalModelID:       &activeModel,
			MultiLocalBlocked:        true,
			SharedPrefixCacheEnabled: true,
			EstimatedKVDeltaMiB:      148.5,
		},
		DetailsCollapsedByDefault: true,
		CreatedAt:                 "2026-12-08T01:46:00Z",
		AirlockRedactedCount:      airlockPtr,
	}
}

// BuildSampleJuryVerdictHTML encodes card inside the exact server-escaped marker tag.
func BuildSampleJuryVerdictHTML(card api.JuryVerdictCard) string {
	raw, _ := json.Marshal(card)
	safe := strings.NewReplacer("<", `\u003c`, ">", `\u003e`, "&", `\u0026`).Replace(string(raw))
	return fmt.Sprintf(`<section class="jv-card"><script type="application/json" data-linger-jury-verdict="1">%s</script></section>`, safe)
}

func (f *FakeServer) handlePhase207Routes(w http.ResponseWriter, r *http.Request) bool {
	path := r.URL.Path

	// Guard against accidentally calling mobile-blocked routes in tests.
	if strings.Contains(path, "/privacy-router/glossary") ||
		strings.Contains(path, "/privacy-router/sessions/") ||
		strings.Contains(path, "/privacy-router/routing/") ||
		strings.Contains(path, "/privacy-router/savings/") ||
		strings.HasPrefix(path, "/v0/local-arena/battles") ||
		strings.HasPrefix(path, "/v0/local-arena/scoreboard") ||
		strings.HasPrefix(path, "/v0/local-arena/self-refine") {
		writeJSONError(w, http.StatusForbidden, "MOBILE_ROUTE_BLOCKED", "route is not allowlisted for mobile")
		return true
	}

	// 1. GET /v0/local-arena/guard
	if path == "/v0/local-arena/guard" && r.Method == http.MethodGet {
		w.Header().Set("Cache-Control", "no-store")
		f.mu.Lock()
		guard := f.privacyJuryStateLocked().Guard
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, guard)
		return true
	}

	// 2. POST /v0/local-arena/debates
	if path == "/v0/local-arena/debates" && r.Method == http.MethodPost {
		w.Header().Set("Cache-Control", "no-store")
		var req api.LocalArenaDebateRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid debate JSON")
			return true
		}
		f.mu.Lock()
		st := f.privacyJuryStateLocked()
		if st.ForceBusy {
			f.mu.Unlock()
			writeJSONError(w, http.StatusTooManyRequests, "jury_busy", "another /jury debate is active")
			return true
		}
		// Mirror node-services validateLocalModelId: reject <2 personas or empty modelId.
		if len(req.Personas) < api.MinJuryJurors || len(req.Personas) > api.MaxJuryJurors {
			f.mu.Unlock()
			writeJSONError(w, http.StatusBadRequest, "debate_failed", "personas must contain between 2 and 8 participants")
			return true
		}
		// Enforce 24 GB single distinct local model guardrail.
		localModels := map[string]struct{}{}
		hasCloud := false
		for _, p := range req.Personas {
			if strings.TrimSpace(p.ModelID) == "" {
				f.mu.Unlock()
				writeJSONError(w, http.StatusBadRequest, "debate_failed", fmt.Sprintf("Persona %q modelId must not be empty", p.PresetID))
				return true
			}
			if p.Provider == api.JuryProviderCloud {
				hasCloud = true
			} else {
				localModels[p.ModelID] = struct{}{}
			}
		}
		if st.Guard.Constrained24GB && len(localModels) > 1 {
			f.mu.Unlock()
			writeJSONError(w, http.StatusConflict, "multi_local_model_blocked", "multiple local models blocked on 24 GB host")
			return true
		}
		if hasCloud && st.ForceCloudDown {
			f.mu.Unlock()
			writeJSONError(w, http.StatusServiceUnavailable, "cloud_caller_unavailable", "cloud caller unavailable")
			return true
		}
		reqCopy := req
		st.LastDebateRequest = &reqCopy
		st.DebateCounter++
		mode := api.JuryModeSingleLocal
		if hasCloud {
			mode = api.JuryModeHybridCloud
		}
		card := SampleJuryVerdictCard(req.Topic, mode)
		card.DebateID = fmt.Sprintf("deb_20261208_%02d", st.DebateCounter)
		f.mu.Unlock()

		writeJSON(w, http.StatusOK, api.LocalArenaDebateResponse{
			DebateID:        card.DebateID,
			Topic:           card.Topic,
			CompletedRounds: card.RoundsCompleted,
			TotalTokens:     card.TotalTokens,
			BudgetExhausted: false,
			VerdictCard:     card,
		})
		return true
	}

	// 3. POST /v0/rooms/:roomId/jury-verdicts
	if strings.HasPrefix(path, "/v0/rooms/") && strings.HasSuffix(path, "/jury-verdicts") && r.Method == http.MethodPost {
		w.Header().Set("Cache-Control", "no-store")
		roomID := strings.TrimSuffix(strings.TrimPrefix(path, "/v0/rooms/"), "/jury-verdicts")
		if roomID == "" || strings.Contains(roomID, "/") {
			return false
		}
		idem := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
		if idem == "" {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Idempotency-Key header is required")
			return true
		}
		var req api.PostRoomJuryVerdictRequest
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid verdict payload")
			return true
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		st := f.privacyJuryStateLocked()
		if st.SensitiveWord != "" && (strings.Contains(req.VerdictCard.Topic, st.SensitiveWord) || strings.Contains(req.VerdictCard.Summary, st.SensitiveWord)) {
			writeJSONError(w, http.StatusUnprocessableEntity, "SENSITIVE_VERDICT_BLOCKED", "verdict contains secret "+st.SensitiveWord+"REDACTED_TEST")
			return true
		}
		if prev, ok := st.PostedIdempotency[idem]; ok {
			w.Header().Set("Idempotent-Replay", "true")
			writeJSON(w, http.StatusCreated, prev)
			return true
		}
		format := req.Format
		if format == "" {
			format = api.RoomJuryFormatHTMLCard
		}
		msgs := f.MessagesByRoom[roomID]
		seq := int64(len(msgs) + 1)
		msg := api.Message{
			ID:          fmt.Sprintf("msg_jury_%d", seq),
			TenantID:    f.TenantID,
			RoomID:      roomID,
			RoomSeq:     &seq,
			Author:      api.ActorRef{ID: "act_human_1", TenantID: f.TenantID, Kind: "human", DisplayName: "Alex Rivera"},
			MessageKind: "conversation",
			RawMessage:  fmt.Sprintf("[Jury: %s] %s", req.VerdictCard.VerdictLabel, req.VerdictCard.Summary),
			CreatedAt:   time.Now().UTC(),
		}
		if format == api.RoomJuryFormatHTMLCard {
			msg.Segments = []api.MessageSegment{
				{
					Type:    "html_fragment",
					Content: "Jury Verdict",
					HTML:    BuildSampleJuryVerdictHTML(req.VerdictCard),
				},
			}
		}
		f.MessagesByRoom[roomID] = append(msgs, msg)
		resp := api.PostRoomJuryVerdictResponse{
			Message:     msg,
			VerdictCard: req.VerdictCard,
			Format:      format,
		}
		st.PostedIdempotency[idem] = resp
		writeJSON(w, http.StatusCreated, resp)
		return true
	}

	// 4-6. /v0/tenants/:tid/local-computers/:cid/privacy-router[...]
	if !strings.HasPrefix(path, "/v0/tenants/") || !strings.Contains(path, "/privacy-router") {
		return false
	}
	parts := strings.Split(strings.TrimPrefix(path, "/v0/"), "/")
	// Expected: ["tenants", tid, "local-computers", cid, "privacy-router", ...]
	if len(parts) < 5 || parts[0] != "tenants" || parts[2] != "local-computers" || parts[4] != "privacy-router" {
		return false
	}
	w.Header().Set("Cache-Control", "no-store")
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.privacyJuryStateLocked()
	if f.TenantID != "" && parts[1] != f.TenantID {
		writeJSONError(w, http.StatusNotFound, "TENANT_NOT_FOUND", "tenant not found")
		return true
	}
	switch {
	case len(parts) == 5 && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{
			"computer_id":       parts[3],
			"policy":            st.Policy,
			"glossary":          st.GlossaryWire,
			"session_audit":     st.SessionAudit,
			"pending_decisions": st.PendingDecisions,
			"routing_policies":  st.RoutingPolicies,
			"savings":           st.Savings,
		})
		return true

	case len(parts) == 6 && parts[5] == "policy" && r.Method == http.MethodPatch:
		var patch api.PrivacyPolicyPatch
		dec := json.NewDecoder(r.Body)
		dec.DisallowUnknownFields()
		if err := dec.Decode(&patch); err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid policy patch")
			return true
		}
		if patch.Mode != nil {
			if !api.IsValidPrivacyPolicyMode(*patch.Mode) {
				writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "unsupported mode")
				return true
			}
			st.Policy.Mode = *patch.Mode
		}
		if patch.LocalClassifierEnabled != nil {
			st.Policy.LocalClassifierEnabled = *patch.LocalClassifierEnabled
		}
		writeJSON(w, http.StatusOK, st.Policy)
		return true

	case len(parts) == 7 && parts[5] == "decisions" && r.Method == http.MethodPost:
		did := parts[6]
		var body struct {
			Choice api.PrivacyDecisionChoice `json:"choice"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid decision payload")
			return true
		}
		found := false
		rem := make([]api.PendingAirlockDecision, 0, len(st.PendingDecisions))
		for _, d := range st.PendingDecisions {
			if d.DecisionID == did {
				found = true
				continue
			}
			rem = append(rem, d)
		}
		if !found {
			writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "decision not found")
			return true
		}
		st.PendingDecisions = rem
		st.ResolvedDecisions[did] = body.Choice
		w.WriteHeader(http.StatusNoContent)
		return true
	}
	return false
}
