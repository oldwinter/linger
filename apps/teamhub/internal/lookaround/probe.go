package lookaround

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	defaultStage0ProbeTimeoutMs = 10_000
	stage0ProbeHTTPGrace        = 4 * time.Second
	maxStage0ProbeResponseBytes = 32 * 1024
)

// Stage0ProbeRequest configures one zero-token Stage-0 workspace fingerprint
// and host wake-state probe before launching a Stage-1 LLM sweep.
type Stage0ProbeRequest struct {
	TenantID      string
	AgentActorID  string
	ScopeRepos    []string
	ScopeChannels []string
	CheckWake     bool
	IncludeGH     bool
}

// Stage0ProbeResult captures the Local Computer Daemon's deterministic Stage-0
// wake-state and workspace fingerprint probe outcome.
type Stage0ProbeResult struct {
	Supported            bool
	Awake                bool
	WakeReason           string
	WorkspaceFingerprint string
	RepoCount            int
	GHDigestIncluded     bool
}

// SweepProber executes a zero-token Stage-0 fingerprint and host wake probe.
type SweepProber func(ctx context.Context, req Stage0ProbeRequest) (Stage0ProbeResult, error)

type nodeServicesLookAroundProbeRequest struct {
	WorkspaceGrantID string   `json:"workspace_grant_id"`
	ScopeRepos       []string `json:"scope_repos,omitempty"`
	CheckWake        bool     `json:"check_wake"`
	IncludeGH        bool     `json:"include_gh"`
	TimeoutMs        int      `json:"timeout_ms"`
}

type nodeServicesLookAroundProbeResponse struct {
	Awake                bool   `json:"awake"`
	WakeReason           string `json:"wake_reason,omitempty"`
	WorkspaceFingerprint string `json:"workspace_fingerprint"`
	RepoCount            int    `json:"repo_count"`
	GHDigestIncluded     bool   `json:"gh_digest_included,omitempty"`
	Detail               string `json:"detail,omitempty"`
	DurationMs           int64  `json:"duration_ms"`
}

// Probe dispatches a zero-token Stage-0 workspace fingerprint and wake-state
// probe to the Agent's Local Computer Daemon via Node Services. Older Daemons
// that do not yet advertise `look_around_probe` (409 LOOK_AROUND_PROBE_UNSUPPORTED)
// or transient probe errors fail open with Supported=false, Awake=true so
// Stage-1 sweeps remain backward-compatible.
func (r *LiveRunner) Probe(ctx context.Context, req Stage0ProbeRequest) (Stage0ProbeResult, error) {
	if !r.isConfigured() {
		return Stage0ProbeResult{Supported: false, Awake: true}, nil
	}
	if strings.TrimSpace(req.TenantID) == "" || strings.TrimSpace(req.AgentActorID) == "" {
		return Stage0ProbeResult{Supported: false, Awake: true}, nil
	}

	target, err := r.lookupDispatchTarget(ctx, SweepDispatchRequest{
		TenantID:     req.TenantID,
		AgentActorID: req.AgentActorID,
		PolicyMode:   PolicyModeReadOnlySweep,
	})
	if err != nil {
		return Stage0ProbeResult{}, err
	}

	payload := nodeServicesLookAroundProbeRequest{
		WorkspaceGrantID: target.workspaceGrantID,
		ScopeRepos:       req.ScopeRepos,
		CheckWake:        req.CheckWake,
		IncludeGH:        req.IncludeGH,
		TimeoutMs:        defaultStage0ProbeTimeoutMs,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return Stage0ProbeResult{Supported: false, Awake: true}, nil
	}

	endpoint := fmt.Sprintf(
		"%s/v1/tenants/%s/owners/%s/local-computers/%s/look-around:probe",
		r.baseURL,
		url.PathEscape(req.TenantID),
		url.PathEscape(target.ownerActorID),
		url.PathEscape(target.computerID),
	)

	callCtx, cancel := context.WithTimeout(ctx, time.Duration(defaultStage0ProbeTimeoutMs)*time.Millisecond+stage0ProbeHTTPGrace)
	defer cancel()

	httpReq, err := r.newInternalPostRequest(callCtx, endpoint, body)
	if err != nil {
		return Stage0ProbeResult{Supported: false, Awake: true}, nil
	}

	resp, err := r.httpClient.Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return Stage0ProbeResult{}, ctx.Err()
		}
		r.logger.Warn("look_around.stage0_probe_transport_fallback",
			"tenant_id", req.TenantID,
			"agent_actor_id", req.AgentActorID,
			"computer_id", target.computerID,
			"error", err,
		)
		return Stage0ProbeResult{Supported: false, Awake: true}, nil
	}
	defer func() { _ = resp.Body.Close() }()

	rawBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxStage0ProbeResponseBytes))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		var decoded nodeServicesLookAroundProbeResponse
		if unmarshalErr := json.Unmarshal(rawBody, &decoded); unmarshalErr != nil {
			r.logger.Warn("look_around.stage0_probe_decode_fallback",
				"tenant_id", req.TenantID,
				"agent_actor_id", req.AgentActorID,
				"error", unmarshalErr,
			)
			return Stage0ProbeResult{Supported: false, Awake: true}, nil
		}
		return Stage0ProbeResult{
			Supported:            true,
			Awake:                decoded.Awake,
			WakeReason:           strings.TrimSpace(decoded.WakeReason),
			WorkspaceFingerprint: strings.TrimSpace(decoded.WorkspaceFingerprint),
			RepoCount:            decoded.RepoCount,
			GHDigestIncluded:     decoded.GHDigestIncluded,
		}, nil
	}

	errCode, errMsg := decodeNodeServicesError(rawBody, resp.StatusCode)
	if isOfflineErrorResponse(resp.StatusCode, errCode) {
		return Stage0ProbeResult{}, fmt.Errorf("%w: %s", ErrComputerOffline, errMsg)
	}
	if resp.StatusCode == http.StatusConflict && strings.EqualFold(errCode, "LOOK_AROUND_PROBE_UNSUPPORTED") {
		r.logger.Info("look_around.stage0_probe_unsupported_fallback",
			"tenant_id", req.TenantID,
			"agent_actor_id", req.AgentActorID,
			"computer_id", target.computerID,
		)
		return Stage0ProbeResult{Supported: false, Awake: true}, nil
	}

	r.logger.Warn("look_around.stage0_probe_failed_fallback",
		"tenant_id", req.TenantID,
		"agent_actor_id", req.AgentActorID,
		"computer_id", target.computerID,
		"status_code", resp.StatusCode,
		"error_code", errCode,
		"error_message", errMsg,
	)
	return Stage0ProbeResult{Supported: false, Awake: true}, nil
}

// CombineSweepFingerprint produces a single deterministic SHA-256 fingerprint
// combining the Local Computer Daemon's workspace fingerprint, TeamHub channel /
// work-item / decision / suggestion watermarks, and the configured scope.
func CombineSweepFingerprint(
	workspaceFingerprint string,
	watermark store.GetAgentLookAroundTeamHubWatermarkRow,
	scopeRepos, scopeChannels []string,
) string {
	ws := strings.TrimSpace(workspaceFingerprint)
	if ws == "" {
		return ""
	}
	sortedRepos := append([]string(nil), scopeRepos...)
	slices.Sort(sortedRepos)
	sortedChannels := append([]string(nil), scopeChannels...)
	slices.Sort(sortedChannels)

	type combinedPayload struct {
		Version              int      `json:"v"`
		WorkspaceFingerprint string   `json:"workspace_fingerprint"`
		LatestMessageUnixNs  int64    `json:"latest_message_unix_ns"`
		RoomMessageCount     int64    `json:"room_message_count"`
		OpenWorkItemsCount   int64    `json:"open_work_items_count"`
		LatestWorkItemUnixNs int64    `json:"latest_work_item_unix_ns"`
		PendingDecisions     int64    `json:"pending_decisions"`
		LatestDecisionUnixNs int64    `json:"latest_decision_unix_ns"`
		OpenSuggestionsCount int64    `json:"open_suggestions_count"`
		LatestSuggestionNs   int64    `json:"latest_suggestion_unix_ns"`
		ScopeRepos           []string `json:"scope_repos"`
		ScopeChannels        []string `json:"scope_channels"`
	}

	raw, err := json.Marshal(combinedPayload{
		Version:              1,
		WorkspaceFingerprint: ws,
		LatestMessageUnixNs:  tsUnixNano(watermark.LatestMessageAt),
		RoomMessageCount:     watermark.RoomMessageCount,
		OpenWorkItemsCount:   watermark.OpenWorkItemsCount,
		LatestWorkItemUnixNs: tsUnixNano(watermark.LatestWorkItemAt),
		PendingDecisions:     watermark.PendingDecisionsCount,
		LatestDecisionUnixNs: tsUnixNano(watermark.LatestDecisionAt),
		OpenSuggestionsCount: watermark.OpenSuggestionsCount,
		LatestSuggestionNs:   tsUnixNano(watermark.LatestSuggestionAt),
		ScopeRepos:           sortedRepos,
		ScopeChannels:        sortedChannels,
	})
	if err != nil {
		return ws
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func tsUnixNano(ts pgtype.Timestamptz) int64 {
	if !ts.Valid {
		return 0
	}
	return ts.Time.UTC().UnixNano()
}

type stage0Outcome struct {
	skipStatus      string
	nextFingerprint string
	err             error
}

func (s *Service) loadTeamHubWatermark(
	ctx context.Context,
	tenantID, agentActorID string,
) (store.GetAgentLookAroundTeamHubWatermarkRow, error) {
	if db := s.readDB(); db != nil {
		return store.New(db).GetAgentLookAroundTeamHubWatermark(ctx, store.GetAgentLookAroundTeamHubWatermarkParams{
			TenantID:     tenantID,
			AgentActorID: agentActorID,
		})
	}
	if s.beginTx != nil {
		tx, err := s.begin(ctx)
		if err != nil {
			return store.GetAgentLookAroundTeamHubWatermarkRow{}, err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		return store.New(tx).GetAgentLookAroundTeamHubWatermark(ctx, store.GetAgentLookAroundTeamHubWatermarkParams{
			TenantID:     tenantID,
			AgentActorID: agentActorID,
		})
	}
	return store.GetAgentLookAroundTeamHubWatermarkRow{}, nil
}

func (s *Service) evaluateStage0Probe(
	ctx context.Context,
	req SweepDispatchRequest,
	previousFingerprint string,
) stage0Outcome {
	prober := s.getProber()
	if prober == nil {
		return stage0Outcome{}
	}

	watermark, watermarkErr := s.loadTeamHubWatermark(ctx, req.TenantID, req.AgentActorID)
	if watermarkErr != nil {
		s.logger.Warn("look_around.stage0_watermark_fallback",
			"tenant_id", req.TenantID,
			"agent_actor_id", req.AgentActorID,
			"run_id", req.RunID,
			"error", watermarkErr,
		)
	}

	probeRes, probeErr := prober(ctx, Stage0ProbeRequest{
		TenantID:      req.TenantID,
		AgentActorID:  req.AgentActorID,
		ScopeRepos:    req.ScopeRepos,
		ScopeChannels: req.ScopeChannels,
		CheckWake:     !req.Manual,
		IncludeGH:     len(req.ScopeRepos) > 0,
	})
	if probeErr != nil {
		if errors.Is(probeErr, ErrComputerOffline) || isCallerInterrupted(ctx) {
			return stage0Outcome{err: probeErr}
		}
		s.logger.Warn("look_around.stage0_probe_error_fallback",
			"tenant_id", req.TenantID,
			"agent_actor_id", req.AgentActorID,
			"run_id", req.RunID,
			"error", probeErr,
		)
		return stage0Outcome{}
	}
	if !probeRes.Supported {
		return stage0Outcome{}
	}
	if !probeRes.Awake && !req.Manual {
		s.logger.Info("look_around.stage0_skipped_asleep",
			"tenant_id", req.TenantID,
			"agent_actor_id", req.AgentActorID,
			"run_id", req.RunID,
			"wake_reason", probeRes.WakeReason,
		)
		return stage0Outcome{skipStatus: "skipped_asleep"}
	}

	combined := CombineSweepFingerprint(probeRes.WorkspaceFingerprint, watermark, req.ScopeRepos, req.ScopeChannels)
	if !req.Manual && combined != "" && combined == strings.TrimSpace(previousFingerprint) {
		s.logger.Info("look_around.stage0_skipped_unchanged",
			"tenant_id", req.TenantID,
			"agent_actor_id", req.AgentActorID,
			"run_id", req.RunID,
			"repo_count", probeRes.RepoCount,
		)
		return stage0Outcome{skipStatus: "skipped_unchanged"}
	}
	return stage0Outcome{nextFingerprint: combined}
}

func (s *Service) executeTwoStageSweep(
	ctx context.Context,
	runner SweepRunner,
	req SweepDispatchRequest,
	previousFingerprint string,
) (skipStatus string, nextFingerprint string, runErr error) {
	stage0 := s.evaluateStage0Probe(ctx, req, previousFingerprint)
	if stage0.err != nil {
		return "", "", stage0.err
	}
	if stage0.skipStatus != "" {
		return stage0.skipStatus, "", nil
	}
	return "", stage0.nextFingerprint, runner(ctx, req)
}
