package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// DefaultLocalArenaDebateTimeout aligns with Companion Gateway & TeamHub 120s /jury ceiling.
	DefaultLocalArenaDebateTimeout = 120 * time.Second
	// MaxJuryVerdictHTMLBytes mirrors backend juryverdict.MaxRequestBytes (96 KiB)
	// so extracting embedded verdict JSON stays strictly bounded.
	MaxJuryVerdictHTMLBytes = 96 * 1024
	// DefaultJuryLocalModelID & DefaultJuryCloudModelID match Web's
	// jury-composer-dialog.tsx defaults required by node-services validateLocalModelId.
	DefaultJuryLocalModelID = "local-default"
	DefaultJuryCloudModelID = "cloud-default"
	// MinJuryJurors mirrors node-services cyber-debate.ts minimum persona count.
	MinJuryJurors = 2
	// MaxJuryJurors mirrors backend juryverdict.MaxJurors.
	MaxJuryJurors = 8
	// MaxJuryTopicRunes mirrors OpenAPI JuryVerdictCard.topic maxLength.
	MaxJuryTopicRunes = 500
	// JuryVerdictScriptMarker marks the server-escaped JSON payload inside
	// server-authored html_fragment jury verdict messages.
	JuryVerdictScriptMarker = `<script type="application/json" data-linger-jury-verdict="1">`
)

// PrivacyPolicyMode is the host Privacy Airlock enforcement level.
type PrivacyPolicyMode string

const (
	PrivacyPolicyModeStandard   PrivacyPolicyMode = "standard"
	PrivacyPolicyModeStrict     PrivacyPolicyMode = "strict"
	PrivacyPolicyModePermissive PrivacyPolicyMode = "permissive"
	PrivacyPolicyModeOff        PrivacyPolicyMode = "off"
)

// AllPrivacyPolicyModes enumerates supported Privacy Airlock modes in display order.
var AllPrivacyPolicyModes = []PrivacyPolicyMode{
	PrivacyPolicyModeStandard,
	PrivacyPolicyModeStrict,
	PrivacyPolicyModePermissive,
	PrivacyPolicyModeOff,
}

// PrivacyDecisionChoice resolves one pending Airlock escalation on the host.
type PrivacyDecisionChoice string

const (
	PrivacyDecisionPseudonymize PrivacyDecisionChoice = "pseudonymize_and_send"
	PrivacyDecisionFallback     PrivacyDecisionChoice = "fallback_local"
	PrivacyDecisionAbort        PrivacyDecisionChoice = "abort"
)

// PrivacyPolicyState matches GET/PATCH .../privacy-router/policy.
type PrivacyPolicyState struct {
	Mode                   PrivacyPolicyMode `json:"mode"`
	BlockCategories        []string          `json:"block_categories"`
	MaxHighRiskBeforeBlock int               `json:"max_high_risk_before_block"`
	LocalClassifierEnabled bool              `json:"local_classifier_enabled"`
}

// PrivacyPolicyPatch is the minimal mobile PATCH payload for .../privacy-router/policy.
type PrivacyPolicyPatch struct {
	Mode                   *PrivacyPolicyMode `json:"mode,omitempty"`
	LocalClassifierEnabled *bool              `json:"local_classifier_enabled,omitempty"`
}

// PrivacySessionAudit summarizes aggregate Airlock masking counts for the active session.
type PrivacySessionAudit struct {
	SessionID       string         `json:"session_id"`
	TotalRequests   int            `json:"total_requests"`
	Pseudonymized   int            `json:"pseudonymized_count"`
	BlockedCount    int            `json:"blocked_count"`
	AllowedCount    int            `json:"allowed_count"`
	TotalMasked     int            `json:"total_masked"`
	TotalRehydrated int            `json:"total_rehydrated"`
	EntityCounts    map[string]int `json:"entity_counts"`
	LastActivity    string         `json:"last_activity"`
}

// PendingAirlockDecision represents one paused cloud call waiting for human choice.
type PendingAirlockDecision struct {
	DecisionID   string                  `json:"decision_id"`
	SessionID    string                  `json:"session_id"`
	Endpoint     string                  `json:"endpoint"`
	Reason       string                  `json:"reason"`
	EntityCounts map[string]int          `json:"entity_counts"`
	Choices      []PrivacyDecisionChoice `json:"choices"`
	CreatedAt    string                  `json:"created_at"`
}

// TaskRoutingPolicy mirrors the read-only hybrid routing tier summary from the host.
type TaskRoutingPolicy struct {
	TaskKind                   string  `json:"taskKind"`
	Tier                       string  `json:"tier"`
	LatencyBudgetMs            int     `json:"latencyBudgetMs"`
	MinConfidence              float64 `json:"minConfidence"`
	RequirePrivacyAirlockCloud bool    `json:"requirePrivacyAirlockOnCloud"`
}

// TaskSavingsBreakdown reports monthly local vs cloud usage for one task class.
type TaskSavingsBreakdown struct {
	TaskKind          string  `json:"taskKind"`
	LocalCalls        int     `json:"localCalls"`
	CloudCalls        int     `json:"cloudCalls"`
	EscalatedCalls    int     `json:"escalatedCalls"`
	LocalInputTokens  int64   `json:"localInputTokens"`
	LocalOutputTokens int64   `json:"localOutputTokens"`
	CloudInputTokens  int64   `json:"cloudInputTokens"`
	CloudOutputTokens int64   `json:"cloudOutputTokens"`
	SavedUSD          float64 `json:"savedUsd"`
	CloudSpentUSD     float64 `json:"cloudSpentUsd"`
}

// SavingsCockpitSnapshot summarizes monthly local offload savings on the host.
type SavingsCockpitSnapshot struct {
	MonthKey             string                 `json:"monthKey"`
	ReferenceModelID     string                 `json:"referenceModelId"`
	MonthSavedUSD        float64                `json:"month_saved_usd"`
	TotalSavedTokens     int64                  `json:"total_saved_tokens"`
	LocalOffloadRatioPct float64                `json:"local_offload_ratio_pct"`
	MonthCloudSpentUSD   float64                `json:"month_cloud_spent_usd"`
	TotalLocalCalls      int                    `json:"total_local_calls"`
	TotalCloudCalls      int                    `json:"total_cloud_calls"`
	TotalEscalatedCalls  int                    `json:"total_escalated_calls"`
	PerTask              []TaskSavingsBreakdown `json:"per_task"`
	UpdatedAt            string                 `json:"updated_at"`
}

// PrivacyRouterOverview holds the strictly RAM-only mobile projection of
// GET /v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router.
// Raw glossary term strings are intentionally discarded during UnmarshalJSON
// and reduced to GlossaryCount so sensitive customer/project terms never
// persist to SQLite or linger in mobile memory.
type PrivacyRouterOverview struct {
	ComputerID       string                       `json:"computer_id"`
	Policy           PrivacyPolicyState           `json:"policy"`
	GlossaryCount    int                          `json:"-"`
	SessionAudit     PrivacySessionAudit          `json:"session_audit"`
	PendingDecisions []PendingAirlockDecision     `json:"pending_decisions"`
	RoutingPolicies  map[string]TaskRoutingPolicy `json:"routing_policies"`
	Savings          SavingsCockpitSnapshot       `json:"savings"`
}

// UnmarshalJSON decodes PrivacyRouterOverview while stripping raw glossary terms
// down to an aggregate entry count.
func (o *PrivacyRouterOverview) UnmarshalJSON(data []byte) error {
	type wireOverview struct {
		ComputerID       string                       `json:"computer_id"`
		Policy           PrivacyPolicyState           `json:"policy"`
		Glossary         []json.RawMessage            `json:"glossary"`
		SessionAudit     PrivacySessionAudit          `json:"session_audit"`
		PendingDecisions []PendingAirlockDecision     `json:"pending_decisions"`
		RoutingPolicies  map[string]TaskRoutingPolicy `json:"routing_policies"`
		Savings          SavingsCockpitSnapshot       `json:"savings"`
	}
	var w wireOverview
	if err := json.Unmarshal(data, &w); err != nil {
		return err
	}
	*o = PrivacyRouterOverview{
		ComputerID:       w.ComputerID,
		Policy:           w.Policy,
		GlossaryCount:    len(w.Glossary),
		SessionAudit:     w.SessionAudit,
		PendingDecisions: w.PendingDecisions,
		RoutingPolicies:  w.RoutingPolicies,
		Savings:          w.Savings,
	}
	return nil
}

// JuryPersonaProvider identifies where an individual juror persona runs.
type JuryPersonaProvider string

const (
	JuryProviderLocal JuryPersonaProvider = "local"
	JuryProviderCloud JuryPersonaProvider = "cloud"
)

// JuryVoteStance is a structured stance cast by one juror during synthesis.
type JuryVoteStance string

const (
	JuryStanceSupport JuryVoteStance = "support"
	JuryStanceCaution JuryVoteStance = "caution"
	JuryStanceOppose  JuryVoteStance = "oppose"
	JuryStanceAbstain JuryVoteStance = "abstain"
)

// JuryVoteLight is the compact lamp color derived from juror stance.
type JuryVoteLight string

const (
	JuryLightGreen   JuryVoteLight = "green"
	JuryLightAmber   JuryVoteLight = "amber"
	JuryLightRed     JuryVoteLight = "red"
	JuryLightNeutral JuryVoteLight = "neutral"
)

// JuryMode describes the execution topology enforced by the 24 GB local memory guard.
type JuryMode string

const (
	JuryModeSingleLocal JuryMode = "single_local_multi_persona"
	JuryModeHybridCloud JuryMode = "hybrid_local_plus_cloud"
	JuryModeMultiLocal  JuryMode = "multi_local"
)

// JuryVerdictLabel is the overall verdict lamp synthesized across jurors.
type JuryVerdictLabel string

const (
	JuryVerdictConsensus JuryVerdictLabel = "consensus"
	JuryVerdictSplit     JuryVerdictLabel = "split"
	JuryVerdictCaution   JuryVerdictLabel = "caution"
)

// JuryVerdictTallies counts juror stances across the panel.
type JuryVerdictTallies struct {
	Support int `json:"support"`
	Caution int `json:"caution"`
	Oppose  int `json:"oppose"`
	Abstain int `json:"abstain"`
}

// JuryJurorVerdict represents one juror lamp row inside a JuryVerdictCard.
type JuryJurorVerdict struct {
	PersonaID string              `json:"persona_id"`
	Name      string              `json:"name"`
	RoleLabel string              `json:"role_label"`
	ModelID   string              `json:"model_id"`
	Provider  JuryPersonaProvider `json:"provider"`
	Stance    JuryVoteStance      `json:"stance"`
	Light     JuryVoteLight       `json:"light"`
	Headline  string              `json:"headline"`
	LatencyMs int                 `json:"latency_ms"`
}

// JuryDivergencePosition pairs one persona with its position on a disputed point.
type JuryDivergencePosition struct {
	PersonaID string `json:"personaId"`
	Stance    string `json:"stance"`
}

// JuryDivergence records one explicit disagreement point surfaced by the panel.
type JuryDivergence struct {
	Topic     string                   `json:"topic"`
	Positions []JuryDivergencePosition `json:"positions"`
}

// JuryVerdictMemoryGuard snapshots the 24 GB unified-memory guard used during the run.
type JuryVerdictMemoryGuard struct {
	Constrained24GB          bool    `json:"constrained_24gb"`
	MaxActiveDebates         int     `json:"max_active_debates"`
	EffectiveConcurrency     int     `json:"effective_concurrency"`
	ActiveLocalModelID       *string `json:"active_local_model_id"`
	MultiLocalBlocked        bool    `json:"multi_local_blocked"`
	SharedPrefixCacheEnabled bool    `json:"shared_prefix_cache_enabled"`
	EstimatedKVDeltaMiB      float64 `json:"estimated_kv_delta_mib"`
}

// JuryVerdictCard matches OpenAPI JuryVerdictCard (schema_version = 1).
type JuryVerdictCard struct {
	SchemaVersion             int                    `json:"schema_version"`
	DebateID                  string                 `json:"debate_id"`
	Topic                     string                 `json:"topic"`
	JuryMode                  JuryMode               `json:"jury_mode"`
	Summary                   string                 `json:"summary"`
	VerdictLabel              JuryVerdictLabel       `json:"verdict_label"`
	Tallies                   JuryVerdictTallies     `json:"tallies"`
	Jurors                    []JuryJurorVerdict     `json:"jurors"`
	Consensus                 []string               `json:"consensus"`
	Divergences               []JuryDivergence       `json:"divergences"`
	RecommendedNextSteps      []string               `json:"recommended_next_steps"`
	RoundsCompleted           int                    `json:"rounds_completed"`
	TotalTokens               int                    `json:"total_tokens"`
	BudgetExhausted           bool                   `json:"budget_exhausted"`
	ParseMode                 string                 `json:"parse_mode"`
	MemoryGuard               JuryVerdictMemoryGuard `json:"memory_guard"`
	DetailsCollapsedByDefault bool                   `json:"details_collapsed_by_default"`
	CreatedAt                 string                 `json:"created_at"`
	AirlockRedactedCount      *int                   `json:"airlock_redacted_count,omitempty"`
}

// JuryMemoryGuardStatus matches GET /v0/local-arena/guard.
type JuryMemoryGuardStatus struct {
	HostTotalMemoryBytes        int64   `json:"host_total_memory_bytes"`
	Constrained16GB             bool    `json:"constrained_16gb"`
	Constrained24GB             bool    `json:"constrained_24gb"`
	MaxActiveDebates            int     `json:"max_active_debates"`
	ActiveDebates               int     `json:"active_debates"`
	MaxConcurrency              int     `json:"max_concurrency"`
	MaxDistinctLocalModels      *int    `json:"max_distinct_local_models"`
	ActiveLocalModelBytes       int64   `json:"active_local_model_bytes"`
	HeavyModelSingleConcurrency bool    `json:"heavy_model_single_concurrency"`
	DefaultMaxTokensPerTurn     int     `json:"default_max_tokens_per_turn"`
	HardMaxTokensPerTurn        int     `json:"hard_max_tokens_per_turn"`
	DefaultMaxTotalTokens       int     `json:"default_max_total_tokens"`
	HardMaxTotalTokens          int     `json:"hard_max_total_tokens"`
	EstimatedKVBudgetCeilingMiB float64 `json:"estimated_kv_budget_ceiling_mib"`
}

// LocalArenaDebatePersonaInput selects one built-in preset juror for POST /v0/local-arena/debates.
type LocalArenaDebatePersonaInput struct {
	PresetID string              `json:"presetId"`
	ModelID  string              `json:"modelId"`
	Provider JuryPersonaProvider `json:"provider,omitempty"`
}

// LocalArenaDebateRequest is the POST /v0/local-arena/debates request payload.
type LocalArenaDebateRequest struct {
	Topic             string                         `json:"topic"`
	Context           string                         `json:"context,omitempty"`
	Personas          []LocalArenaDebatePersonaInput `json:"personas"`
	Rounds            int                            `json:"rounds,omitempty"`
	ModeratorModelID  string                         `json:"moderatorModelId,omitempty"`
	ModeratorProvider JuryPersonaProvider            `json:"moderatorProvider,omitempty"`
	MaxConcurrency    int                            `json:"maxConcurrency,omitempty"`
	MaxTokensPerTurn  int                            `json:"maxTokensPerTurn,omitempty"`
	MaxTotalTokens    int                            `json:"maxTotalTokens,omitempty"`
}

// LocalArenaDebateResponse decodes the relevant mobile fields of CyberDebateResult.
type LocalArenaDebateResponse struct {
	DebateID        string          `json:"debateId"`
	Topic           string          `json:"topic"`
	CompletedRounds int             `json:"completedRounds"`
	TotalTokens     int             `json:"totalTokens"`
	BudgetExhausted bool            `json:"budgetExhausted"`
	VerdictCard     JuryVerdictCard `json:"verdict_card"`
}

// RoomJuryVerdictFormat selects how POST /v0/rooms/{roomId}/jury-verdicts commits a card.
type RoomJuryVerdictFormat string

const (
	RoomJuryFormatHTMLCard    RoomJuryVerdictFormat = "html_card"
	RoomJuryFormatTextSummary RoomJuryVerdictFormat = "text_summary"
)

// PostRoomJuryVerdictRequest matches OpenAPI PostRoomJuryVerdictRequest.
type PostRoomJuryVerdictRequest struct {
	VerdictCard JuryVerdictCard       `json:"verdict_card"`
	Format      RoomJuryVerdictFormat `json:"format,omitempty"`
}

// PostRoomJuryVerdictResponse matches OpenAPI PostRoomJuryVerdictResponse.
type PostRoomJuryVerdictResponse struct {
	Message     Message               `json:"message"`
	VerdictCard JuryVerdictCard       `json:"verdict_card"`
	Format      RoomJuryVerdictFormat `json:"format"`
}

// ExtractJuryVerdictCardFromHTML safely extracts the server-embedded JSON
// JuryVerdictCard (schema_version = 1) from a Room html_fragment without
// invoking any WebView or script execution.
func ExtractJuryVerdictCardFromHTML(htmlFrag string) (JuryVerdictCard, bool) {
	if len(htmlFrag) == 0 || len(htmlFrag) > MaxJuryVerdictHTMLBytes*2 {
		return JuryVerdictCard{}, false
	}
	start := strings.Index(htmlFrag, JuryVerdictScriptMarker)
	if start < 0 {
		return JuryVerdictCard{}, false
	}
	payload := htmlFrag[start+len(JuryVerdictScriptMarker):]
	end := strings.Index(payload, "</script>")
	if end <= 0 || end > MaxJuryVerdictHTMLBytes {
		return JuryVerdictCard{}, false
	}
	rawJSON := strings.TrimSpace(payload[:end])
	var card JuryVerdictCard
	if err := json.Unmarshal([]byte(rawJSON), &card); err != nil {
		return JuryVerdictCard{}, false
	}
	if card.SchemaVersion != 1 || strings.TrimSpace(card.DebateID) == "" ||
		strings.TrimSpace(card.Topic) == "" || len(card.Jurors) == 0 || len(card.Jurors) > MaxJuryJurors {
		return JuryVerdictCard{}, false
	}
	return card, true
}

// IsValidPrivacyPolicyMode reports whether mode is one of the 4 allowed Airlock modes.
func IsValidPrivacyPolicyMode(mode PrivacyPolicyMode) bool {
	switch mode {
	case PrivacyPolicyModeStandard, PrivacyPolicyModeStrict, PrivacyPolicyModePermissive, PrivacyPolicyModeOff:
		return true
	default:
		return false
	}
}

// GetPrivacyRouterOverview calls the allowlisted route
// GET /v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router.
func (c *Client) GetPrivacyRouterOverview(ctx context.Context, tenantID, computerID string) (PrivacyRouterOverview, error) {
	tid := strings.TrimSpace(tenantID)
	cid := strings.TrimSpace(computerID)
	if tid == "" || cid == "" {
		return PrivacyRouterOverview{}, errors.New("api: tenantID and computerID are required")
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/local-computers/%s/privacy-router", url.PathEscape(tid), url.PathEscape(cid))
	var out PrivacyRouterOverview
	if err := c.DoJSON(ctx, http.MethodGet, endpoint, nil, &out); err != nil {
		return PrivacyRouterOverview{}, err
	}
	return out, nil
}

// UpdatePrivacyRouterPolicy calls the allowlisted route
// PATCH /v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/policy.
func (c *Client) UpdatePrivacyRouterPolicy(ctx context.Context, tenantID, computerID string, patch PrivacyPolicyPatch) (PrivacyPolicyState, error) {
	tid := strings.TrimSpace(tenantID)
	cid := strings.TrimSpace(computerID)
	if tid == "" || cid == "" {
		return PrivacyPolicyState{}, errors.New("api: tenantID and computerID are required")
	}
	if patch.Mode != nil && !IsValidPrivacyPolicyMode(*patch.Mode) {
		return PrivacyPolicyState{}, fmt.Errorf("api: invalid privacy policy mode %q", *patch.Mode)
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/local-computers/%s/privacy-router/policy", url.PathEscape(tid), url.PathEscape(cid))
	var out PrivacyPolicyState
	if err := c.DoJSON(ctx, http.MethodPatch, endpoint, patch, &out); err != nil {
		return PrivacyPolicyState{}, err
	}
	return out, nil
}

// SubmitPrivacyRouterDecision calls the allowlisted route
// POST /v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/decisions/{decisionId}.
func (c *Client) SubmitPrivacyRouterDecision(ctx context.Context, tenantID, computerID, decisionID string, choice PrivacyDecisionChoice) error {
	tid := strings.TrimSpace(tenantID)
	cid := strings.TrimSpace(computerID)
	did := strings.TrimSpace(decisionID)
	if tid == "" || cid == "" || did == "" {
		return errors.New("api: tenantID, computerID, and decisionID are required")
	}
	switch choice {
	case PrivacyDecisionPseudonymize, PrivacyDecisionFallback, PrivacyDecisionAbort:
	default:
		return fmt.Errorf("api: invalid privacy decision choice %q", choice)
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/local-computers/%s/privacy-router/decisions/%s",
		url.PathEscape(tid), url.PathEscape(cid), url.PathEscape(did))
	return c.DoJSON(ctx, http.MethodPost, endpoint, map[string]PrivacyDecisionChoice{"choice": choice}, nil)
}

// GetLocalArenaGuard calls the allowlisted route GET /v0/local-arena/guard.
func (c *Client) GetLocalArenaGuard(ctx context.Context) (JuryMemoryGuardStatus, error) {
	var out JuryMemoryGuardStatus
	if err := c.DoJSON(ctx, http.MethodGet, "/v0/local-arena/guard", nil, &out); err != nil {
		return JuryMemoryGuardStatus{}, err
	}
	return out, nil
}

// RunLocalArenaDebate calls the allowlisted route POST /v0/local-arena/debates
// via c.sseHTTP (same pinned TLS / Noise_XK Relay transport & redirect guard,
// Timeout: 0) so long multi-persona /jury runs honor up to 120s ctx deadlines
// instead of being truncated by the default 20s c.http.Timeout.
func (c *Client) RunLocalArenaDebate(ctx context.Context, req LocalArenaDebateRequest) (LocalArenaDebateResponse, error) {
	req.Topic = strings.TrimSpace(req.Topic)
	if req.Topic == "" {
		return LocalArenaDebateResponse{}, errors.New("api: jury debate topic is required")
	}
	if len(req.Personas) < MinJuryJurors || len(req.Personas) > MaxJuryJurors {
		return LocalArenaDebateResponse{}, fmt.Errorf("api: personas must contain %d to %d items", MinJuryJurors, MaxJuryJurors)
	}
	for i, p := range req.Personas {
		if strings.TrimSpace(p.ModelID) == "" {
			return LocalArenaDebateResponse{}, fmt.Errorf("api: personas[%d].modelId must not be empty", i)
		}
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, DefaultLocalArenaDebateTimeout)
		defer cancel()
	}
	payload, err := json.Marshal(req)
	if err != nil {
		return LocalArenaDebateResponse{}, fmt.Errorf("api: marshal jury debate request: %w", err)
	}
	fullURL, err := c.resolveRequestURL("/v0/local-arena/debates")
	if err != nil {
		return LocalArenaDebateResponse{}, err
	}
	httpReq, err := c.buildRequest(ctx, http.MethodPost, fullURL, bytes.NewReader(payload), map[string]string{
		"Content-Type":  "application/json",
		"Cache-Control": "no-store",
	})
	if err != nil {
		return LocalArenaDebateResponse{}, err
	}
	httpClient := c.sseHTTP
	if httpClient == nil {
		httpClient = c.http
	}
	start := time.Now()
	resp, err := httpClient.Do(httpReq)
	rtt := time.Since(start)
	if err != nil {
		return LocalArenaDebateResponse{}, err
	}
	defer resp.Body.Close()

	c.mu.Lock()
	c.lastRTT = rtt
	mode := c.mode
	c.mu.Unlock()
	if mode == AuthModeDirect {
		c.captureSessionCookie(resp)
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxJSONResponseBytes+1))
	if err != nil {
		return LocalArenaDebateResponse{}, fmt.Errorf("api: read jury debate response: %w", err)
	}
	if int64(len(raw)) > maxJSONResponseBytes {
		return LocalArenaDebateResponse{}, fmt.Errorf("api: response exceeds maximum allowed size (%d bytes)", maxJSONResponseBytes)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return LocalArenaDebateResponse{}, parseAPIError(resp.StatusCode, raw)
	}
	var out LocalArenaDebateResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		return LocalArenaDebateResponse{}, fmt.Errorf("api: decode jury debate response: %w", err)
	}
	return out, nil
}

// PostRoomJuryVerdict calls the allowlisted route POST /v0/rooms/{roomId}/jury-verdicts
// with a required Idempotency-Key header to commit one single collapsed verdict card.
func (c *Client) PostRoomJuryVerdict(ctx context.Context, roomID string, req PostRoomJuryVerdictRequest, idempotencyKey string) (PostRoomJuryVerdictResponse, error) {
	rid := strings.TrimSpace(roomID)
	if rid == "" {
		return PostRoomJuryVerdictResponse{}, errors.New("api: roomID is required")
	}
	if req.VerdictCard.SchemaVersion != 1 || len(req.VerdictCard.Jurors) == 0 {
		return PostRoomJuryVerdictResponse{}, errors.New("api: valid schema_version=1 verdict_card is required")
	}
	if req.Format == "" {
		req.Format = RoomJuryFormatHTMLCard
	}
	endpoint := fmt.Sprintf("/v0/rooms/%s/jury-verdicts", url.PathEscape(rid))
	var out PostRoomJuryVerdictResponse
	if err := c.DoJSONWithHeaders(ctx, http.MethodPost, endpoint, req, resolveIdempotencyHeaders(idempotencyKey), &out); err != nil {
		return PostRoomJuryVerdictResponse{}, err
	}
	return out, nil
}
