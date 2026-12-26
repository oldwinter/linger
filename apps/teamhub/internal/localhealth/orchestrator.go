package localhealth

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"golang.org/x/sync/singleflight"
)

var (
	// ErrForbidden indicates a non-owner attempted a write operation on a Local Computer.
	ErrForbidden = errors.New("only the computer owner can modify local health tuning")
	// ErrComputerOffline indicates the target Local Computer is currently offline.
	ErrComputerOffline = errors.New("local computer is offline")
	// ErrUnsupported indicates the connected Local Computer Daemon predates local health controls.
	ErrUnsupported = errors.New("local computer daemon does not support local health checkup")
	// ErrInvalidRequest indicates invalid request fields or parameter ranges.
	ErrInvalidRequest = errors.New("invalid local health request")
	// ErrNotFound indicates the requested report or snapshot was not found.
	ErrNotFound = errors.New("local health resource was not found")
)

const (
	defaultSummaryPerComputerTimeout = 5 * time.Second
	defaultSummaryFlightTimeout      = 30 * time.Second
	defaultCompensateTimeout         = 15 * time.Second
	maxSummaryConcurrency            = 8
)

// DaemonControlError wraps an upstream error from the Agent Service / Daemon local_ai_control path.
type DaemonControlError struct {
	Status      int
	Code        string
	Message     string
	Unsupported bool
	Offline     bool
	DriftedKeys []string
}

func (e *DaemonControlError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return fmt.Sprintf("daemon local_ai_control error (%s)", e.Code)
}

// ApplyConflictError represents an HTTP 409 conflict during tuning apply.
type ApplyConflictError struct {
	Code        httpapi.LocalHealthApplyConflictErrorCode
	Message     string
	DriftedKeys []string
	Retryable   bool
}

func (e *ApplyConflictError) Error() string { return e.Message }

// RollbackConflictError represents an HTTP 409 conflict during tuning rollback.
type RollbackConflictError struct {
	Code        httpapi.LocalHealthRollbackConflictErrorCode
	Message     string
	DriftedKeys []string
	Retryable   bool
}

func (e *RollbackConflictError) Error() string { return e.Message }

// ViewerContext identifies the authenticated Human calling the orchestrator.
type ViewerContext struct {
	AccountID string
	ActorID   string
	TenantID  string
}

// FallbackCloudRoute describes whether a ready cloud runtime is available on the computer.
type FallbackCloudRoute struct {
	Available    bool   `json:"available"`
	RuntimeType  string `json:"runtime_type,omitempty"`
	RuntimeModel string `json:"runtime_model,omitempty"`
}

// ComputerInfo carries the Local Computer metadata needed by the stateless orchestrator.
type ComputerInfo struct {
	ComputerID    string
	DisplayName   string
	TenantID      string
	OwnerActorID  string
	Online        bool
	FallbackCloud *FallbackCloudRoute
}

// SystemRouteRecord mirrors one row in TeamHub system_model_routes.
type SystemRouteRecord struct {
	WorkloadKind           string   `json:"workload_kind"`
	Mode                   string   `json:"mode"`
	ComputerID             string   `json:"computer_id"`
	LocalRuntimeType       string   `json:"local_runtime_type"`
	RuntimeModel           string   `json:"runtime_model"`
	RuntimeReasoningEffort string   `json:"runtime_reasoning_effort"`
	RuntimeTemperature     *float64 `json:"runtime_temperature,omitempty"`
	UpdatedAt              string   `json:"updated_at"`
}

// ComputerAgentRecord mirrors one owner-placed Agent on a Local Computer.
type ComputerAgentRecord struct {
	AgentID                string `json:"agent_id"`
	ActorID                string `json:"-"`
	Name                   string `json:"name"`
	RuntimeType            string `json:"runtime_type"`
	RuntimeModel           string `json:"runtime_model"`
	RuntimeReasoningEffort string `json:"runtime_reasoning_effort"`
	ConfigurationRevision  int64  `json:"configuration_revision"`
	Busy                   bool   `json:"busy"`
	PendingRuntimeType     string `json:"-"`
	PendingRuntimeModel    string `json:"-"`
	PendingReasoningEffort string `json:"-"`
}

// AgentRuntimeUpdate is one TeamHub-layer Agent runtime configuration change.
type AgentRuntimeUpdate struct {
	AgentID                string
	RuntimeType            string
	RuntimeModel           string
	RuntimeReasoningEffort string
}

// DaemonControlClient dispatches local_health_* control actions to a Local Computer Daemon.
type DaemonControlClient interface {
	Dispatch(ctx context.Context, computer ComputerInfo, action string, payload map[string]any) (map[string]any, error)
}

// SystemRouteStore reads and mutates TeamHub system_model_routes.
type SystemRouteStore interface {
	ListSystemRoutes(ctx context.Context, accountID, tenantID string) ([]SystemRouteRecord, error)
	UpdateSystemRoute(ctx context.Context, accountID, tenantID string, route SystemRouteRecord) (SystemRouteRecord, error)
}

// AgentRegistryStore reads owned computers/agents and mutates Agent runtime configs.
type AgentRegistryStore interface {
	ListOwnedComputers(ctx context.Context, tenantID, ownerActorID string) ([]ComputerInfo, error)
	ListComputerAgents(ctx context.Context, tenantID, ownerActorID, computerID string) ([]ComputerAgentRecord, error)
	UpdateComputerAgentRuntime(ctx context.Context, tenantID, ownerActorID, computerID string, update AgentRuntimeUpdate) (deferred bool, err error)
}

// EventBroadcaster emits realtime invalidation hints after health/tuning changes.
type EventBroadcaster interface {
	BroadcastLocalModelsRefresh(ctx context.Context, tenantID, computerID string)
}

// Orchestrator coordinates stateless Two-Phase Saga local health operations
// between TeamHub stores and Local Computer Daemons with zero Postgres migrations.
type Orchestrator struct {
	daemon        DaemonControlClient
	routes        SystemRouteStore
	agents        AgentRegistryStore
	broadcaster   EventBroadcaster
	now           func() time.Time
	summaryTTL    time.Duration
	summaryFlight singleflight.Group
}

// NewOrchestrator constructs a stateless local health orchestrator.
func NewOrchestrator(
	daemon DaemonControlClient,
	routes SystemRouteStore,
	agents AgentRegistryStore,
	broadcaster EventBroadcaster,
) *Orchestrator {
	return &Orchestrator{
		daemon:      daemon,
		routes:      routes,
		agents:      agents,
		broadcaster: broadcaster,
		now:         time.Now,
		summaryTTL:  defaultSummaryPerComputerTimeout,
	}
}

// WithClock overrides the clock used for timestamps (primarily for deterministic tests).
func (o *Orchestrator) WithClock(now func() time.Time) *Orchestrator {
	if now != nil {
		o.now = now
	}
	return o
}

// WithSummaryTimeout overrides the per-computer summary fan-out timeout.
func (o *Orchestrator) WithSummaryTimeout(d time.Duration) *Orchestrator {
	if d > 0 {
		o.summaryTTL = d
	}
	return o
}

// GetTenantSummary concurrently gathers lightweight health summaries across the
// viewer's Local Computers without letting offline or legacy Daemons fail the rollup.
// Concurrent requests for the same viewer coalesce in-flight on a detached
// bounded context so canceling the first caller does not abort coalesced peers.
func (o *Orchestrator) GetTenantSummary(
	ctx context.Context,
	viewer ViewerContext,
) (httpapi.TenantLocalHealthSummaryResponse, error) {
	empty := httpapi.TenantLocalHealthSummaryResponse{
		HighestSeverity: httpapi.LocalHealthSummarySeverityNone,
		ActionableCount: 0,
		RegressedCount:  0,
		Computers:       []httpapi.LocalHealthComputerSummary{},
	}
	if err := ctx.Err(); err != nil {
		return empty, err
	}
	if o.agents == nil {
		return empty, nil
	}
	key := viewer.TenantID + "\x00" + viewer.AccountID + "\x00" + viewer.ActorID
	ch := o.summaryFlight.DoChan(key, func() (any, error) {
		flightCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), o.summaryFlightTimeout())
		defer cancel()
		return o.loadTenantSummary(flightCtx, viewer)
	})
	select {
	case <-ctx.Done():
		return empty, ctx.Err()
	case res := <-ch:
		if res.Err != nil {
			return empty, res.Err
		}
		return cloneTenantLocalHealthSummaryResponse(res.Val.(httpapi.TenantLocalHealthSummaryResponse)), nil
	}
}

func (o *Orchestrator) summaryFlightTimeout() time.Duration {
	if o.summaryTTL*2 > defaultSummaryFlightTimeout {
		return o.summaryTTL * 2
	}
	return defaultSummaryFlightTimeout
}

func (o *Orchestrator) loadTenantSummary(
	ctx context.Context,
	viewer ViewerContext,
) (httpapi.TenantLocalHealthSummaryResponse, error) {
	resp := httpapi.TenantLocalHealthSummaryResponse{
		HighestSeverity: httpapi.LocalHealthSummarySeverityNone,
		ActionableCount: 0,
		RegressedCount:  0,
		Computers:       []httpapi.LocalHealthComputerSummary{},
	}
	if o.agents == nil {
		return resp, nil
	}
	computers, err := o.agents.ListOwnedComputers(ctx, viewer.TenantID, viewer.ActorID)
	if err != nil {
		return resp, err
	}
	if len(computers) == 0 {
		return resp, nil
	}

	summaries := make([]httpapi.LocalHealthComputerSummary, len(computers))
	sem := make(chan struct{}, maxSummaryConcurrency)
	var wg sync.WaitGroup
	now := o.now()

	for i, comp := range computers {
		isOwner := viewer.ActorID != "" && comp.OwnerActorID == viewer.ActorID
		if !comp.Online || o.daemon == nil {
			summaries[i] = placeholderComputerSummary(comp, false, true, isOwner, now)
			continue
		}
		wg.Add(1)
		go func(idx int, c ComputerInfo, owner bool) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			callCtx, cancel := context.WithTimeout(ctx, o.summaryTTL)
			defer cancel()

			raw, callErr := o.daemon.Dispatch(callCtx, c, "local_health_summary", map[string]any{
				"computer_id": c.ComputerID,
			})
			if callErr != nil {
				if isUnsupportedError(callErr) {
					summaries[idx] = placeholderComputerSummary(c, true, false, owner, now)
					return
				}
				summaries[idx] = placeholderComputerSummary(c, false, true, owner, now)
				return
			}
			decoded, decErr := convertJSON[httpapi.LocalHealthComputerSummary](raw)
			if decErr != nil {
				summaries[idx] = placeholderComputerSummary(c, true, false, owner, now)
				return
			}
			decoded.ComputerId = c.ComputerID
			if decoded.ComputerName == "" {
				decoded.ComputerName = c.DisplayName
			}
			decoded.Online = true
			decoded.Supported = true
			decoded.ViewerIsOwner = owner
			if !owner {
				redactSummaryForNonOwner(&decoded)
			}
			if decoded.EngineKind == "" {
				decoded.EngineKind = httpapi.LocalHealthEngineKindNone
			}
			if decoded.Status == "" {
				decoded.Status = httpapi.LocalHealthStatusCollecting
			}
			if decoded.MinSampleTurns < 1 {
				decoded.MinSampleTurns = defaultMinSampleTurns
			}
			if decoded.UpdatedAtMs <= 0 {
				decoded.UpdatedAtMs = now.UTC().UnixMilli()
			}
			summaries[idx] = decoded
		}(i, comp, isOwner)
	}
	wg.Wait()

	resp.Computers = summaries
	for _, s := range summaries {
		if s.Online && s.Supported && s.ViewerIsOwner {
			resp.ActionableCount += s.ActionableFindingCount
			if s.Status == httpapi.LocalHealthStatusRegressed || s.RollbackRecommended ||
				(s.VerificationVerdict != nil && *s.VerificationVerdict == httpapi.LocalHealthVerificationVerdictRegressed) {
				resp.RegressedCount++
			}
		}
		sev := summarySeverityForComputer(s)
		if severityRank(sev) > severityRank(resp.HighestSeverity) {
			resp.HighestSeverity = sev
		}
	}
	return resp, nil
}

func cloneTenantLocalHealthSummaryResponse(in httpapi.TenantLocalHealthSummaryResponse) httpapi.TenantLocalHealthSummaryResponse {
	out := in
	out.Computers = make([]httpapi.LocalHealthComputerSummary, len(in.Computers))
	for i, c := range in.Computers {
		cloned := c
		cloned.ActiveReportFingerprint = cloneLocalHealthPtr(c.ActiveReportFingerprint)
		cloned.ActiveReportId = cloneLocalHealthPtr(c.ActiveReportId)
		cloned.SnoozedUntilMs = cloneLocalHealthPtr(c.SnoozedUntilMs)
		cloned.TopBottleneckCode = cloneLocalHealthPtr(c.TopBottleneckCode)
		cloned.TopRuleId = cloneLocalHealthPtr(c.TopRuleId)
		cloned.VerificationVerdict = cloneLocalHealthPtr(c.VerificationVerdict)
		out.Computers[i] = cloned
	}
	return out
}

func cloneLocalHealthPtr[T any](in *T) *T {
	if in == nil {
		return nil
	}
	v := *in
	return &v
}

// GetOverview returns the complete health overview for one Local Computer,
// attaching TeamHub route/agent context and degrading gracefully for offline or
// legacy Daemons.
func (o *Orchestrator) GetOverview(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
) (httpapi.LocalHealthOverviewResponse, error) {
	viewerIsOwner := viewer.ActorID != "" && viewer.ActorID == computer.OwnerActorID
	now := o.now()
	if !computer.Online || o.daemon == nil {
		return emptyOverview(computer, false, true, viewerIsOwner, now), nil
	}
	teamhubCtx := o.buildTeamHubContext(ctx, viewer, computer, viewerIsOwner)
	raw, err := o.daemon.Dispatch(ctx, computer, "local_health_overview", map[string]any{
		"computer_id":     computer.ComputerID,
		"viewer_is_owner": viewerIsOwner,
		"teamhub_context": teamhubCtx,
	})
	if err != nil {
		if isUnsupportedError(err) {
			return emptyOverview(computer, true, false, viewerIsOwner, now), nil
		}
		if isOfflineError(err) {
			return emptyOverview(computer, false, true, viewerIsOwner, now), nil
		}
		return httpapi.LocalHealthOverviewResponse{}, err
	}
	decoded, err := convertJSON[httpapi.LocalHealthOverviewResponse](raw)
	if err != nil {
		return httpapi.LocalHealthOverviewResponse{}, err
	}
	normalizeOverview(&decoded, computer, true, true, viewerIsOwner, now)
	return decoded, nil
}

// RunCheckup runs an on-demand deterministic health checkup on an owned online Local Computer.
func (o *Orchestrator) RunCheckup(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	req httpapi.RunLocalHealthCheckupRequest,
) (httpapi.RunLocalHealthCheckupResponse, error) {
	if viewer.ActorID == "" || viewer.ActorID != computer.OwnerActorID {
		return httpapi.RunLocalHealthCheckupResponse{}, ErrForbidden
	}
	if !computer.Online || o.daemon == nil {
		return httpapi.RunLocalHealthCheckupResponse{}, ErrComputerOffline
	}
	force := false
	if req.Force != nil {
		force = *req.Force
	}
	teamhubCtx := o.buildTeamHubContext(ctx, viewer, computer, true)
	raw, err := o.daemon.Dispatch(ctx, computer, "local_health_run_checkup", map[string]any{
		"computer_id":     computer.ComputerID,
		"force":           force,
		"teamhub_context": teamhubCtx,
	})
	if err != nil {
		return httpapi.RunLocalHealthCheckupResponse{}, err
	}
	decoded, err := convertJSON[httpapi.RunLocalHealthCheckupResponse](raw)
	if err != nil {
		return httpapi.RunLocalHealthCheckupResponse{}, err
	}
	now := o.now()
	normalizeReport(&decoded.Report, computer.ComputerID)
	normalizeOverview(&decoded.Overview, computer, true, true, true, now)
	o.broadcastRefresh(ctx, viewer.TenantID, computer.ComputerID)
	return decoded, nil
}

// sagaStep mirrors one Daemon-planned mutation step inside prepare_apply.
type sagaStep struct {
	StepIndex   int            `json:"step_index"`
	KnobKey     string         `json:"knob_key"`
	TargetID    string         `json:"target_id"`
	BeforeValue string         `json:"before_value"`
	AfterValue  string         `json:"after_value"`
	Payload     map[string]any `json:"payload"`
}

type teamHubStateBundle struct {
	SystemRoutes map[string]SystemRouteRecord   `json:"system_routes"`
	Agents       map[string]ComputerAgentRecord `json:"agents"`
}

type prepareApplyResponse struct {
	AlreadyApplied       bool                              `json:"already_applied"`
	Snapshot             httpapi.LocalHealthTuningSnapshot `json:"snapshot"`
	Verification         *httpapi.LocalHealthVerification  `json:"verification"`
	PendingAgentSwitches []string                          `json:"pending_agent_switches"`
	DaemonSteps          []sagaStep                        `json:"daemon_steps"`
	TeamHubSteps         []sagaStep                        `json:"teamhub_steps"`
	ReloadRequired       bool                              `json:"reload_required"`
	EstimatedReloadSec   int                               `json:"estimated_reload_sec"`
}

type applyDaemonResponse struct {
	Snapshot           httpapi.LocalHealthTuningSnapshot `json:"snapshot"`
	DaemonConfigGen    int64                             `json:"daemon_config_gen"`
	AppliedDaemonKeys  []string                          `json:"applied_daemon_keys"`
	ReloadRequired     bool                              `json:"reload_required"`
	EstimatedReloadSec int                               `json:"estimated_reload_sec"`
}

type finalizeSnapshotResponse struct {
	Snapshot              httpapi.LocalHealthTuningSnapshot `json:"snapshot"`
	Verification          *httpapi.LocalHealthVerification  `json:"verification"`
	CompensatedDaemonKeys []string                          `json:"compensated_daemon_keys"`
}

type appliedTeamHubCompensation struct {
	knobKey     string
	kind        string // "system_route" | "agent"
	beforeRoute SystemRouteRecord
	hadRoute    bool
	beforeAgent ComputerAgentRecord
}

// Apply executes the Two-Phase Saga to apply selected findings atomically
// across Local Daemon knobs and TeamHub routes/agents with full compensation on failure.
func (o *Orchestrator) Apply(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	req httpapi.ApplyLocalHealthTuningRequest,
) (httpapi.ApplyLocalHealthTuningResponse, error) {
	if viewer.ActorID == "" || viewer.ActorID != computer.OwnerActorID {
		return httpapi.ApplyLocalHealthTuningResponse{}, ErrForbidden
	}
	if !computer.Online || o.daemon == nil {
		return httpapi.ApplyLocalHealthTuningResponse{}, ErrComputerOffline
	}
	reportID := strings.TrimSpace(req.ReportId)
	idemKey := strings.TrimSpace(req.IdempotencyKey)
	if reportID == "" || idemKey == "" || len(req.FindingIds) == 0 || len(req.FindingIds) > 32 {
		return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("%w: report_id, finding_ids, and idempotency_key are required", ErrInvalidRequest)
	}
	findingIDs := make([]string, 0, len(req.FindingIds))
	for _, fid := range req.FindingIds {
		trimmed := strings.TrimSpace(fid)
		if trimmed == "" {
			return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("%w: finding_ids must contain non-empty IDs", ErrInvalidRequest)
		}
		findingIDs = append(findingIDs, trimmed)
	}

	// Step 1: Gather exact TeamHub before-state (system_model_routes & computer agents + revisions).
	beforeRoutes, beforeAgents, err := o.captureTeamHubState(ctx, viewer, computer)
	if err != nil {
		return httpapi.ApplyLocalHealthTuningResponse{}, err
	}
	beforeBundle := teamHubStateBundle{
		SystemRoutes: beforeRoutes,
		Agents:       beforeAgents,
	}

	// Step 2 (Saga Phase 1): Prepare snapshot on Daemon (idempotency + optimistic lock).
	preparePayload := map[string]any{
		"computer_id":          computer.ComputerID,
		"report_id":            reportID,
		"finding_ids":          findingIDs,
		"idempotency_key":      idemKey,
		"execution_mode":       string(httpapi.LocalHealthExecutionModeUserConfirmed),
		"teamhub_before_state": beforeBundle,
	}
	if req.ExpectedDaemonConfigGen != nil {
		preparePayload["expected_daemon_config_gen"] = *req.ExpectedDaemonConfigGen
	}
	rawPrepare, err := o.daemon.Dispatch(ctx, computer, "local_health_prepare_apply", preparePayload)
	if err != nil {
		if conflictErr, ok := parseApplyConflictFromError(err); ok {
			return httpapi.ApplyLocalHealthTuningResponse{}, conflictErr
		}
		return httpapi.ApplyLocalHealthTuningResponse{}, err
	}
	if env, isConflict := parseConflictFromData(rawPrepare); isConflict {
		return httpapi.ApplyLocalHealthTuningResponse{}, applyConflictFromEnvelope(env)
	}
	prep, err := convertJSON[prepareApplyResponse](rawPrepare)
	if err != nil {
		return httpapi.ApplyLocalHealthTuningResponse{}, err
	}
	normalizeSnapshot(&prep.Snapshot, computer.ComputerID)
	normalizeVerification(prep.Verification, computer.ComputerID)
	if prep.AlreadyApplied {
		return httpapi.ApplyLocalHealthTuningResponse{
			Snapshot:             prep.Snapshot,
			Verification:         prep.Verification,
			PendingAgentSwitches: nonNilStrings(prep.PendingAgentSwitches),
			ReloadRequired:       prep.ReloadRequired,
			EstimatedReloadSec:   prep.EstimatedReloadSec,
		}, nil
	}

	// Step 3 (Saga Phase 2a): Apply local Daemon knobs & hot reload.
	rawApplyDaemon, err := o.daemon.Dispatch(ctx, computer, "local_health_apply_daemon", map[string]any{
		"computer_id": computer.ComputerID,
		"snapshot_id": prep.Snapshot.SnapshotId,
	})
	if err != nil {
		if compErr := o.compensateDaemonSnapshot(ctx, computer, prep.Snapshot.SnapshotId, err.Error()); compErr != nil {
			return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("apply daemon step failed (needs_reconcile; daemon compensation failed: %s): %w", compErr.Error(), err)
		}
		return httpapi.ApplyLocalHealthTuningResponse{}, err
	}
	daemonApplied, err := convertJSON[applyDaemonResponse](rawApplyDaemon)
	if err != nil {
		if compErr := o.compensateDaemonSnapshot(ctx, computer, prep.Snapshot.SnapshotId, err.Error()); compErr != nil {
			return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("decode apply daemon response failed (needs_reconcile; daemon compensation failed: %s): %w", compErr.Error(), err)
		}
		return httpapi.ApplyLocalHealthTuningResponse{}, err
	}
	reloadRequired := prep.ReloadRequired || daemonApplied.ReloadRequired
	estimatedReloadSec := daemonApplied.EstimatedReloadSec
	if estimatedReloadSec == 0 {
		estimatedReloadSec = prep.EstimatedReloadSec
	}

	// Step 4 (Saga Phase 2b): Execute TeamHub steps with reverse compensation on any failure.
	afterState := teamHubStateBundle{
		SystemRoutes: map[string]SystemRouteRecord{},
		Agents:       map[string]ComputerAgentRecord{},
	}
	currentRoutes := copyRoutesMap(beforeRoutes)
	currentAgents := copyAgentsMap(beforeAgents)
	appliedSteps := make([]appliedTeamHubCompensation, 0, len(prep.TeamHubSteps))
	pendingAgentSwitches := []httpapi.Id{}

	for _, step := range prep.TeamHubSteps {
		comp, deferredAgentID, stepErr := o.executeTeamHubStep(
			ctx, viewer, computer, step, currentRoutes, currentAgents, &afterState,
		)
		if stepErr != nil {
			unrestored := o.compensateTeamHubSteps(ctx, viewer, computer, appliedSteps)
			if compErr := o.compensateDaemonSnapshot(ctx, computer, prep.Snapshot.SnapshotId, stepErr.Error()); compErr != nil {
				unrestored = append(unrestored, "daemon:"+prep.Snapshot.SnapshotId)
			}
			o.broadcastRefresh(ctx, viewer.TenantID, computer.ComputerID)
			if len(unrestored) > 0 {
				slog.Error("localhealth.apply_compensation_incomplete",
					"computer_id", computer.ComputerID,
					"snapshot_id", prep.Snapshot.SnapshotId,
					"unrestored_keys", unrestored,
					"error", stepErr,
				)
				return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("apply teamhub step %s failed (needs_reconcile; unrestored_keys=%v): %w", step.KnobKey, unrestored, stepErr)
			}
			return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("apply teamhub step %s failed (rolled back): %w", step.KnobKey, stepErr)
		}
		appliedSteps = append(appliedSteps, comp)
		if deferredAgentID != "" {
			pendingAgentSwitches = appendUniqueStrings(pendingAgentSwitches, deferredAgentID)
		}
	}

	// Step 5 (Saga Phase 2c): Finalize snapshot on Daemon (freeze 48h baseline + verification).
	rawFinalize, err := o.daemon.Dispatch(ctx, computer, "local_health_finalize_snapshot", map[string]any{
		"computer_id":            computer.ComputerID,
		"snapshot_id":            prep.Snapshot.SnapshotId,
		"outcome":                "succeeded",
		"pending_agent_switches": pendingAgentSwitches,
		"teamhub_after_state":    afterState,
		"error_detail":           "",
	})
	if err != nil {
		// Before compensating, inspect the snapshot's actual state on Daemon: if Finalize(succeeded)
		// already committed before a transport timeout, return success instead of blindly issuing failed_compensate.
		inspected, inspErr := o.inspectFinalizeSnapshot(ctx, computer, prep.Snapshot.SnapshotId)
		if inspErr == nil && inspected.Snapshot.Status == httpapi.LocalHealthSnapshotStatusApplied {
			snapshotOut := inspected.Snapshot
			normalizeSnapshot(&snapshotOut, computer.ComputerID)
			normalizeVerification(inspected.Verification, computer.ComputerID)
			o.broadcastRefresh(ctx, viewer.TenantID, computer.ComputerID)
			return httpapi.ApplyLocalHealthTuningResponse{
				Snapshot:             snapshotOut,
				Verification:         inspected.Verification,
				PendingAgentSwitches: nonNilStrings(pendingAgentSwitches),
				ReloadRequired:       reloadRequired,
				EstimatedReloadSec:   estimatedReloadSec,
			}, nil
		}
		if inspErr != nil {
			slog.Error("localhealth.finalize_inspect_failed",
				"computer_id", computer.ComputerID,
				"snapshot_id", prep.Snapshot.SnapshotId,
				"finalize_error", err,
				"inspect_error", inspErr,
			)
			o.broadcastRefresh(ctx, viewer.TenantID, computer.ComputerID)
			return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("finalize snapshot uncertain (needs_reconcile; inspect failed: %s): %w", inspErr.Error(), err)
		}
		unrestored := o.compensateTeamHubSteps(ctx, viewer, computer, appliedSteps)
		if compErr := o.compensateDaemonSnapshot(ctx, computer, prep.Snapshot.SnapshotId, err.Error()); compErr != nil {
			unrestored = append(unrestored, "daemon:"+prep.Snapshot.SnapshotId)
		}
		o.broadcastRefresh(ctx, viewer.TenantID, computer.ComputerID)
		if len(unrestored) > 0 {
			slog.Error("localhealth.finalize_compensation_incomplete",
				"computer_id", computer.ComputerID,
				"snapshot_id", prep.Snapshot.SnapshotId,
				"unrestored_keys", unrestored,
				"error", err,
			)
			return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("finalize snapshot failed (needs_reconcile; unrestored_keys=%v): %w", unrestored, err)
		}
		return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("finalize snapshot failed (rolled back): %w", err)
	}
	finalized, err := convertJSON[finalizeSnapshotResponse](rawFinalize)
	if err != nil {
		unrestored := o.compensateTeamHubSteps(ctx, viewer, computer, appliedSteps)
		if compErr := o.compensateDaemonSnapshot(ctx, computer, prep.Snapshot.SnapshotId, err.Error()); compErr != nil {
			unrestored = append(unrestored, "daemon:"+prep.Snapshot.SnapshotId)
		}
		if len(unrestored) > 0 {
			return httpapi.ApplyLocalHealthTuningResponse{}, fmt.Errorf("decode finalize response failed (needs_reconcile; unrestored_keys=%v): %w", unrestored, err)
		}
		return httpapi.ApplyLocalHealthTuningResponse{}, err
	}
	snapshotOut := finalized.Snapshot
	if snapshotOut.SnapshotId == "" {
		snapshotOut = daemonApplied.Snapshot
	}
	if snapshotOut.SnapshotId == "" {
		snapshotOut = prep.Snapshot
	}
	normalizeSnapshot(&snapshotOut, computer.ComputerID)
	normalizeVerification(finalized.Verification, computer.ComputerID)

	o.broadcastRefresh(ctx, viewer.TenantID, computer.ComputerID)
	return httpapi.ApplyLocalHealthTuningResponse{
		Snapshot:             snapshotOut,
		Verification:         finalized.Verification,
		PendingAgentSwitches: nonNilStrings(pendingAgentSwitches),
		ReloadRequired:       reloadRequired,
		EstimatedReloadSec:   estimatedReloadSec,
	}, nil
}

type rollbackPrepareResponse struct {
	AlreadyRolledBack  bool                              `json:"already_rolled_back"`
	Snapshot           httpapi.LocalHealthTuningSnapshot `json:"snapshot"`
	TeamHubBeforeState *teamHubStateBundle               `json:"teamhub_before_state"`
	RestoredDaemonKeys []string                          `json:"restored_daemon_keys"`
	SkippedDaemonKeys  []string                          `json:"skipped_daemon_keys"`
	RestoredKeys       []string                          `json:"restored_keys"`
	SkippedKeys        []string                          `json:"skipped_keys"`
}

type rollbackFinalizeResponse struct {
	Snapshot     httpapi.LocalHealthTuningSnapshot `json:"snapshot"`
	RestoredKeys []string                          `json:"restored_keys"`
	SkippedKeys  []string                          `json:"skipped_keys"`
}

// Rollback reverts a previously applied tuning snapshot with manual drift protection
// across both Daemon and TeamHub layers, recording a 30-day dedup cooldown on finalize.
func (o *Orchestrator) Rollback(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	req httpapi.RollbackLocalHealthTuningRequest,
) (httpapi.RollbackLocalHealthTuningResponse, error) {
	if viewer.ActorID == "" || viewer.ActorID != computer.OwnerActorID {
		return httpapi.RollbackLocalHealthTuningResponse{}, ErrForbidden
	}
	if !computer.Online || o.daemon == nil {
		return httpapi.RollbackLocalHealthTuningResponse{}, ErrComputerOffline
	}
	snapshotID := strings.TrimSpace(req.SnapshotId)
	idemKey := strings.TrimSpace(req.IdempotencyKey)
	if snapshotID == "" || idemKey == "" {
		return httpapi.RollbackLocalHealthTuningResponse{}, fmt.Errorf("%w: snapshot_id and idempotency_key are required", ErrInvalidRequest)
	}
	force := req.Force != nil && *req.Force
	skipDrifted := req.SkipDriftedKeys != nil && *req.SkipDriftedKeys
	reason := "user_manual"
	if req.Reason != nil && strings.TrimSpace(*req.Reason) != "" {
		reason = strings.TrimSpace(*req.Reason)
	}

	// Step 1: Capture current TeamHub state and reliably fetch target snapshot by ID
	// (never silently bypassing TeamHub drift detection on transient lookup error or >16 snapshots).
	currentRoutes, currentAgents, err := o.captureTeamHubState(ctx, viewer, computer)
	if err != nil {
		return httpapi.RollbackLocalHealthTuningResponse{}, err
	}
	knownSnapshot, alreadyRolledBack, err := o.inspectSnapshotForRollback(ctx, viewer, computer, snapshotID)
	if err != nil {
		return httpapi.RollbackLocalHealthTuningResponse{}, err
	}
	normalizeSnapshot(&knownSnapshot, computer.ComputerID)
	if alreadyRolledBack || knownSnapshot.Status == httpapi.LocalHealthSnapshotStatusRolledBack {
		return httpapi.RollbackLocalHealthTuningResponse{
			Snapshot:     knownSnapshot,
			RestoredKeys: []string{},
			SkippedKeys:  []string{},
		}, nil
	}
	teamhubDrifted := detectTeamHubDrift(knownSnapshot.ParamDiffs, currentRoutes, currentAgents)

	// Step 2: Daemon prepare_and_apply_daemon phase (checks daemon + teamhub drift before mutating Daemon).
	prepPayload := map[string]any{
		"computer_id":          computer.ComputerID,
		"snapshot_id":          snapshotID,
		"idempotency_key":      idemKey,
		"phase":                "prepare_and_apply_daemon",
		"force":                force,
		"skip_drifted_keys":    skipDrifted,
		"reason":               reason,
		"teamhub_drifted_keys": teamhubDrifted,
	}
	rawPrep, err := o.daemon.Dispatch(ctx, computer, "local_health_rollback_daemon", prepPayload)
	if err != nil {
		if conflictErr, ok := parseRollbackConflictFromError(err); ok {
			conflictErr.DriftedKeys = appendUniqueStrings(conflictErr.DriftedKeys, teamhubDrifted...)
			return httpapi.RollbackLocalHealthTuningResponse{}, conflictErr
		}
		return httpapi.RollbackLocalHealthTuningResponse{}, err
	}
	if env, isConflict := parseConflictFromData(rawPrep); isConflict {
		conflictErr := rollbackConflictFromEnvelope(env)
		conflictErr.DriftedKeys = appendUniqueStrings(conflictErr.DriftedKeys, teamhubDrifted...)
		return httpapi.RollbackLocalHealthTuningResponse{}, conflictErr
	}
	prep, err := convertJSON[rollbackPrepareResponse](rawPrep)
	if err != nil {
		return httpapi.RollbackLocalHealthTuningResponse{}, err
	}
	if prep.Snapshot.SnapshotId == "" {
		prep.Snapshot = knownSnapshot
	}
	normalizeSnapshot(&prep.Snapshot, computer.ComputerID)
	if prep.AlreadyRolledBack || prep.Snapshot.Status == httpapi.LocalHealthSnapshotStatusRolledBack {
		restored := appendUniqueStrings([]string{}, prep.RestoredDaemonKeys...)
		restored = appendUniqueStrings(restored, prep.RestoredKeys...)
		skipped := appendUniqueStrings([]string{}, prep.SkippedDaemonKeys...)
		skipped = appendUniqueStrings(skipped, prep.SkippedKeys...)
		return httpapi.RollbackLocalHealthTuningResponse{
			Snapshot:     prep.Snapshot,
			RestoredKeys: nonNilStrings(restored),
			SkippedKeys:  nonNilStrings(skipped),
		}, nil
	}

	driftedSet := make(map[string]bool, len(teamhubDrifted))
	for _, k := range teamhubDrifted {
		driftedSet[k] = true
	}

	// Step 3: Reverse-order restore TeamHub routes and agent configurations.
	restoredTeamHub := []string{}
	skippedTeamHub := []string{}
	for i := len(prep.Snapshot.ParamDiffs) - 1; i >= 0; i-- {
		diff := prep.Snapshot.ParamDiffs[i]
		if diff.Layer != httpapi.LocalHealthParamLayerTeamhub {
			continue
		}
		if driftedSet[diff.KnobKey] && !force {
			if !skipDrifted {
				return httpapi.RollbackLocalHealthTuningResponse{}, &RollbackConflictError{
					Code:        httpapi.LocalHealthRollbackConflictManualDriftDetected,
					Message:     "Manual configuration edits were detected after this tuning snapshot was applied.",
					DriftedKeys: nonNilStrings(teamhubDrifted),
					Retryable:   false,
				}
			}
			skippedTeamHub = appendUniqueStrings(skippedTeamHub, diff.KnobKey)
			continue
		}
		if restoreErr := o.restoreTeamHubDiff(ctx, viewer, computer, diff, prep.TeamHubBeforeState, currentAgents); restoreErr != nil {
			return httpapi.RollbackLocalHealthTuningResponse{}, fmt.Errorf("rollback teamhub knob %s failed: %w", diff.KnobKey, restoreErr)
		}
		restoredTeamHub = appendUniqueStrings(restoredTeamHub, diff.KnobKey)
	}

	// Step 4: Finalize rollback on Daemon (marks snapshot/verification rolled_back + 30d cooldown).
	rawFinalize, err := o.daemon.Dispatch(ctx, computer, "local_health_rollback_daemon", map[string]any{
		"computer_id":          computer.ComputerID,
		"snapshot_id":          snapshotID,
		"idempotency_key":      idemKey,
		"phase":                "finalize",
		"force":                force,
		"skip_drifted_keys":    skipDrifted,
		"reason":               reason,
		"teamhub_drifted_keys": teamhubDrifted,
	})
	if err != nil {
		return httpapi.RollbackLocalHealthTuningResponse{}, err
	}
	finalized, err := convertJSON[rollbackFinalizeResponse](rawFinalize)
	if err != nil {
		return httpapi.RollbackLocalHealthTuningResponse{}, err
	}
	snapOut := finalized.Snapshot
	if snapOut.SnapshotId == "" {
		snapOut = prep.Snapshot
	}
	normalizeSnapshot(&snapOut, computer.ComputerID)

	skippedKeys := appendUniqueStrings([]string{}, prep.SkippedDaemonKeys...)
	skippedKeys = appendUniqueStrings(skippedKeys, finalized.SkippedKeys...)
	skippedKeys = appendUniqueStrings(skippedKeys, skippedTeamHub...)
	skippedSet := make(map[string]bool, len(skippedKeys))
	for _, k := range skippedKeys {
		skippedSet[k] = true
	}
	rawRestored := appendUniqueStrings([]string{}, prep.RestoredDaemonKeys...)
	rawRestored = appendUniqueStrings(rawRestored, finalized.RestoredKeys...)
	rawRestored = appendUniqueStrings(rawRestored, restoredTeamHub...)
	restoredKeys := make([]string, 0, len(rawRestored))
	for _, k := range rawRestored {
		if !skippedSet[k] {
			restoredKeys = append(restoredKeys, k)
		}
	}

	o.broadcastRefresh(ctx, viewer.TenantID, computer.ComputerID)
	return httpapi.RollbackLocalHealthTuningResponse{
		Snapshot:     snapOut,
		RestoredKeys: nonNilStrings(restoredKeys),
		SkippedKeys:  nonNilStrings(skippedKeys),
	}, nil
}

// Dismiss forwards snooze, dismiss, or mark_viewed actions to the Daemon.
func (o *Orchestrator) Dismiss(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	req httpapi.DismissLocalHealthFindingRequest,
) (httpapi.DismissLocalHealthFindingResponse, error) {
	if viewer.ActorID == "" || viewer.ActorID != computer.OwnerActorID {
		return httpapi.DismissLocalHealthFindingResponse{}, ErrForbidden
	}
	if !computer.Online || o.daemon == nil {
		return httpapi.DismissLocalHealthFindingResponse{}, ErrComputerOffline
	}
	reportID := strings.TrimSpace(req.ReportId)
	if reportID == "" || !validDismissAction(req.Action) {
		return httpapi.DismissLocalHealthFindingResponse{}, fmt.Errorf("%w: report_id and valid action are required", ErrInvalidRequest)
	}
	if req.SnoozeDays != nil && (*req.SnoozeDays < 1 || *req.SnoozeDays > 90) {
		return httpapi.DismissLocalHealthFindingResponse{}, fmt.Errorf("%w: snooze_days must be between 1 and 90", ErrInvalidRequest)
	}
	payload := map[string]any{
		"computer_id": computer.ComputerID,
		"report_id":   reportID,
		"action":      string(req.Action),
	}
	if req.FindingId != nil && strings.TrimSpace(*req.FindingId) != "" {
		payload["finding_id"] = strings.TrimSpace(*req.FindingId)
	}
	if req.RuleId != nil && strings.TrimSpace(string(*req.RuleId)) != "" {
		payload["rule_id"] = string(*req.RuleId)
	}
	if req.DedupFingerprint != nil && strings.TrimSpace(*req.DedupFingerprint) != "" {
		payload["dedup_fingerprint"] = strings.TrimSpace(*req.DedupFingerprint)
	}
	if req.SnoozeDays != nil {
		payload["snooze_days"] = *req.SnoozeDays
	}
	raw, err := o.daemon.Dispatch(ctx, computer, "local_health_dismiss", payload)
	if err != nil {
		return httpapi.DismissLocalHealthFindingResponse{}, err
	}
	decoded, err := convertJSON[httpapi.DismissLocalHealthFindingResponse](raw)
	if err != nil {
		return httpapi.DismissLocalHealthFindingResponse{}, err
	}
	if decoded.ReportStatus == "" {
		switch req.Action {
		case httpapi.LocalHealthDismissActionSnooze:
			decoded.ReportStatus = httpapi.LocalHealthReportStatusSnoozed
		case httpapi.LocalHealthDismissActionDismiss:
			decoded.ReportStatus = httpapi.LocalHealthReportStatusDismissed
		default:
			decoded.ReportStatus = httpapi.LocalHealthReportStatusViewed
		}
	}
	o.broadcastRefresh(ctx, viewer.TenantID, computer.ComputerID)
	return decoded, nil
}

// UpdatePolicy validates and forwards policy updates to the Local Computer Daemon.
func (o *Orchestrator) UpdatePolicy(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	patch httpapi.LocalHealthPolicyPatch,
) (httpapi.UpdateLocalHealthPolicyResponse, error) {
	if viewer.ActorID == "" || viewer.ActorID != computer.OwnerActorID {
		return httpapi.UpdateLocalHealthPolicyResponse{}, ErrForbidden
	}
	if !computer.Online || o.daemon == nil {
		return httpapi.UpdateLocalHealthPolicyResponse{}, ErrComputerOffline
	}
	payload := map[string]any{
		"computer_id": computer.ComputerID,
	}
	if patch.Mode != nil {
		switch *patch.Mode {
		case httpapi.LocalHealthPolicyModeRecommendOnly,
			httpapi.LocalHealthPolicyModeAutoSafe,
			httpapi.LocalHealthPolicyModeDisabled:
			payload["mode"] = string(*patch.Mode)
		default:
			return httpapi.UpdateLocalHealthPolicyResponse{}, fmt.Errorf("%w: unsupported policy mode", ErrInvalidRequest)
		}
	}
	if patch.PeriodicIntervalHours != nil {
		if *patch.PeriodicIntervalHours < 24 || *patch.PeriodicIntervalHours > 720 {
			return httpapi.UpdateLocalHealthPolicyResponse{}, fmt.Errorf("%w: periodic_interval_hours must be in [24, 720]", ErrInvalidRequest)
		}
		payload["periodic_interval_hours"] = *patch.PeriodicIntervalHours
	}
	if patch.VerificationHours != nil {
		if *patch.VerificationHours < 6 || *patch.VerificationHours > 168 {
			return httpapi.UpdateLocalHealthPolicyResponse{}, fmt.Errorf("%w: verification_hours must be in [6, 168]", ErrInvalidRequest)
		}
		payload["verification_hours"] = *patch.VerificationHours
	}
	if patch.MinSampleTurns != nil {
		if *patch.MinSampleTurns < 5 || *patch.MinSampleTurns > 200 {
			return httpapi.UpdateLocalHealthPolicyResponse{}, fmt.Errorf("%w: min_sample_turns must be in [5, 200]", ErrInvalidRequest)
		}
		payload["min_sample_turns"] = *patch.MinSampleTurns
	}
	if patch.MaxAutoRiskLevel != nil {
		switch *patch.MaxAutoRiskLevel {
		case httpapi.LocalHealthAutoRiskLevelLow, httpapi.LocalHealthAutoRiskLevelMedium:
			payload["max_auto_risk_level"] = string(*patch.MaxAutoRiskLevel)
		default:
			return httpapi.UpdateLocalHealthPolicyResponse{}, fmt.Errorf("%w: unsupported max_auto_risk_level", ErrInvalidRequest)
		}
	}
	if patch.AutoRollbackEnabled != nil {
		payload["auto_rollback_enabled"] = *patch.AutoRollbackEnabled
	}
	raw, err := o.daemon.Dispatch(ctx, computer, "local_health_policy_update", payload)
	if err != nil {
		return httpapi.UpdateLocalHealthPolicyResponse{}, err
	}
	decoded, err := convertJSON[httpapi.UpdateLocalHealthPolicyResponse](raw)
	if err != nil {
		return httpapi.UpdateLocalHealthPolicyResponse{}, err
	}
	if decoded.Policy.Mode == "" {
		// Support Daemons returning the policy struct directly as data.
		if direct, directErr := convertJSON[httpapi.LocalHealthPolicy](raw); directErr == nil && direct.Mode != "" {
			decoded.Policy = direct
		}
	}
	o.broadcastRefresh(ctx, viewer.TenantID, computer.ComputerID)
	return decoded, nil
}

func (o *Orchestrator) buildTeamHubContext(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	viewerIsOwner bool,
) map[string]any {
	routesOut := []SystemRouteRecord{}
	agentsOut := []ComputerAgentRecord{}
	fallback := FallbackCloudRoute{Available: false}
	if computer.FallbackCloud != nil {
		fallback = *computer.FallbackCloud
	}
	if viewerIsOwner {
		if o.routes != nil {
			if list, err := o.routes.ListSystemRoutes(ctx, viewer.AccountID, viewer.TenantID); err == nil && list != nil {
				routesOut = list
			}
		}
		if o.agents != nil {
			if list, err := o.agents.ListComputerAgents(ctx, viewer.TenantID, viewer.ActorID, computer.ComputerID); err == nil && list != nil {
				agentsOut = list
			}
		}
	}
	return map[string]any{
		"system_routes":        routesOut,
		"agents":               agentsOut,
		"fallback_cloud_route": fallback,
	}
}

func (o *Orchestrator) captureTeamHubState(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
) (map[string]SystemRouteRecord, map[string]ComputerAgentRecord, error) {
	routesMap := map[string]SystemRouteRecord{}
	if o.routes != nil {
		list, err := o.routes.ListSystemRoutes(ctx, viewer.AccountID, viewer.TenantID)
		if err != nil {
			return nil, nil, err
		}
		for _, r := range list {
			routesMap[r.WorkloadKind] = r
		}
	}
	agentsMap := map[string]ComputerAgentRecord{}
	if o.agents != nil {
		list, err := o.agents.ListComputerAgents(ctx, viewer.TenantID, viewer.ActorID, computer.ComputerID)
		if err != nil {
			return nil, nil, err
		}
		for _, a := range list {
			agentsMap[a.AgentID] = a
		}
	}
	return routesMap, agentsMap, nil
}

func (o *Orchestrator) executeTeamHubStep(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	step sagaStep,
	currentRoutes map[string]SystemRouteRecord,
	currentAgents map[string]ComputerAgentRecord,
	afterState *teamHubStateBundle,
) (appliedTeamHubCompensation, string, error) {
	switch {
	case strings.HasPrefix(step.KnobKey, "teamhub.system_route:"):
		if o.routes == nil {
			return appliedTeamHubCompensation{}, "", errors.New("system route store is unavailable")
		}
		workloadKind := parseKnobKeyTarget(step.KnobKey, "teamhub.system_route:", step.TargetID)
		if workloadKind == "" {
			return appliedTeamHubCompensation{}, "", fmt.Errorf("%w: missing workload kind in %s", ErrInvalidRequest, step.KnobKey)
		}
		before, hadBefore := currentRoutes[workloadKind]
		target := parseSystemRouteFromStep(workloadKind, computer.ComputerID, step)
		// Effort-only tuning on the same custom route must never wipe an
		// existing custom sampling temperature when the step payload omitted
		// runtime_temperature.
		_, hasExplicitTemp := step.Payload["runtime_temperature"]
		if !hasExplicitTemp &&
			hadBefore &&
			before.Mode == string(httpapi.SystemModelRouteModeCustom) &&
			target.Mode == string(httpapi.SystemModelRouteModeCustom) &&
			before.LocalRuntimeType == target.LocalRuntimeType &&
			before.RuntimeModel == target.RuntimeModel &&
			before.RuntimeTemperature != nil {
			tempCopy := *before.RuntimeTemperature
			target.RuntimeTemperature = &tempCopy
		}
		updated, err := o.routes.UpdateSystemRoute(ctx, viewer.AccountID, viewer.TenantID, target)
		if err != nil {
			return appliedTeamHubCompensation{}, "", err
		}
		if updated.WorkloadKind == "" {
			updated = target
		}
		currentRoutes[workloadKind] = updated
		afterState.SystemRoutes[workloadKind] = updated
		return appliedTeamHubCompensation{
			knobKey:     step.KnobKey,
			kind:        "system_route",
			beforeRoute: before,
			hadRoute:    hadBefore,
		}, "", nil

	case strings.HasPrefix(step.KnobKey, "teamhub.agent_reasoning_effort:"),
		strings.HasPrefix(step.KnobKey, "teamhub.agent_model:"):
		if o.agents == nil {
			return appliedTeamHubCompensation{}, "", errors.New("agent registry store is unavailable")
		}
		prefix := "teamhub.agent_reasoning_effort:"
		isModel := strings.HasPrefix(step.KnobKey, "teamhub.agent_model:")
		if isModel {
			prefix = "teamhub.agent_model:"
		}
		agentID := parseKnobKeyTarget(step.KnobKey, prefix, step.TargetID)
		before, ok := currentAgents[agentID]
		if !ok {
			return appliedTeamHubCompensation{}, "", fmt.Errorf("%w: agent %s not found on computer", ErrNotFound, agentID)
		}
		update := AgentRuntimeUpdate{
			AgentID:                agentID,
			RuntimeType:            before.RuntimeType,
			RuntimeModel:           before.RuntimeModel,
			RuntimeReasoningEffort: before.RuntimeReasoningEffort,
		}
		if rt, _ := step.Payload["runtime_type"].(string); strings.TrimSpace(rt) != "" {
			update.RuntimeType = strings.TrimSpace(rt)
		}
		if isModel {
			modelVal := strings.TrimSpace(step.AfterValue)
			if m, _ := step.Payload["runtime_model"].(string); strings.TrimSpace(m) != "" {
				modelVal = strings.TrimSpace(m)
			}
			if modelVal == "" {
				return appliedTeamHubCompensation{}, "", fmt.Errorf("%w: empty runtime_model for %s", ErrInvalidRequest, agentID)
			}
			update.RuntimeModel = modelVal
		} else {
			effortVal := strings.TrimSpace(step.AfterValue)
			if e, _ := step.Payload["runtime_reasoning_effort"].(string); strings.TrimSpace(e) != "" {
				effortVal = strings.TrimSpace(e)
			} else if e, _ := step.Payload["reasoning_effort"].(string); strings.TrimSpace(e) != "" {
				effortVal = strings.TrimSpace(e)
			}
			update.RuntimeReasoningEffort = effortVal
		}
		deferred, err := o.agents.UpdateComputerAgentRuntime(ctx, viewer.TenantID, viewer.ActorID, computer.ComputerID, update)
		if err != nil {
			return appliedTeamHubCompensation{}, "", err
		}
		afterAgent := before
		afterAgent.RuntimeType = update.RuntimeType
		afterAgent.RuntimeModel = update.RuntimeModel
		afterAgent.RuntimeReasoningEffort = update.RuntimeReasoningEffort
		if !deferred {
			afterAgent.ConfigurationRevision++
		}
		currentAgents[agentID] = afterAgent
		afterState.Agents[agentID] = afterAgent
		deferredID := ""
		if deferred {
			deferredID = agentID
		}
		return appliedTeamHubCompensation{
			knobKey:     step.KnobKey,
			kind:        "agent",
			beforeAgent: before,
		}, deferredID, nil

	default:
		return appliedTeamHubCompensation{}, "", fmt.Errorf("%w: unsupported teamhub knob %s", ErrInvalidRequest, step.KnobKey)
	}
}

func (o *Orchestrator) inspectFinalizeSnapshot(
	ctx context.Context,
	computer ComputerInfo,
	snapshotID string,
) (finalizeSnapshotResponse, error) {
	if o.daemon == nil || snapshotID == "" {
		return finalizeSnapshotResponse{}, ErrComputerOffline
	}
	inspCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), defaultCompensateTimeout)
	defer cancel()
	raw, err := o.daemon.Dispatch(inspCtx, computer, "local_health_finalize_snapshot", map[string]any{
		"computer_id": computer.ComputerID,
		"snapshot_id": snapshotID,
		"outcome":     "inspect",
	})
	if err != nil {
		return finalizeSnapshotResponse{}, err
	}
	return convertJSON[finalizeSnapshotResponse](raw)
}

func (o *Orchestrator) inspectSnapshotForRollback(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	snapshotID string,
) (httpapi.LocalHealthTuningSnapshot, bool, error) {
	raw, err := o.daemon.Dispatch(ctx, computer, "local_health_rollback_daemon", map[string]any{
		"computer_id": computer.ComputerID,
		"snapshot_id": snapshotID,
		"phase":       "inspect",
	})
	if err == nil {
		inspected, decErr := convertJSON[rollbackPrepareResponse](raw)
		if decErr != nil {
			return httpapi.LocalHealthTuningSnapshot{}, false, decErr
		}
		if inspected.Snapshot.SnapshotId != "" {
			return inspected.Snapshot, inspected.AlreadyRolledBack, nil
		}
	}
	var dcErr *DaemonControlError
	if err != nil && (!errors.As(err, &dcErr) || dcErr.Code != "LOCAL_HEALTH_INVALID") {
		// Propagate real transport/not-found/offline errors instead of silently bypassing drift checks.
		return httpapi.LocalHealthTuningSnapshot{}, false, err
	}
	// Compatibility fallback for older Daemons without rollback inspect phase:
	// require Overview to succeed and locate snapshotID explicitly.
	overview, ovErr := o.GetOverview(ctx, viewer, computer)
	if ovErr != nil {
		return httpapi.LocalHealthTuningSnapshot{}, false, ovErr
	}
	if !overview.Supported {
		return httpapi.LocalHealthTuningSnapshot{}, false, ErrUnsupported
	}
	for i := range overview.Snapshots {
		if overview.Snapshots[i].SnapshotId == snapshotID {
			s := overview.Snapshots[i]
			return s, s.Status == httpapi.LocalHealthSnapshotStatusRolledBack, nil
		}
	}
	return httpapi.LocalHealthTuningSnapshot{}, false, fmt.Errorf("%w: tuning snapshot %s not found", ErrNotFound, snapshotID)
}

func (o *Orchestrator) compensateTeamHubSteps(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	applied []appliedTeamHubCompensation,
) []string {
	if len(applied) == 0 {
		return nil
	}
	compCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), defaultCompensateTimeout)
	defer cancel()
	var failedKeys []string
	for i := len(applied) - 1; i >= 0; i-- {
		step := applied[i]
		switch step.kind {
		case "system_route":
			if o.routes == nil {
				continue
			}
			restore := step.beforeRoute
			if !step.hadRoute {
				kind := parseKnobKeyTarget(step.knobKey, "teamhub.system_route:", "")
				restore = SystemRouteRecord{
					WorkloadKind: kind,
					Mode:         string(httpapi.SystemModelRouteModeFollowAnotherMe),
				}
			}
			if _, compErr := o.routes.UpdateSystemRoute(compCtx, viewer.AccountID, viewer.TenantID, restore); compErr != nil {
				slog.Error("localhealth.compensate_route_failed",
					"computer_id", computer.ComputerID,
					"knob_key", step.knobKey,
					"error", compErr,
				)
				failedKeys = appendUniqueStrings(failedKeys, step.knobKey)
			}
		case "agent":
			if o.agents == nil {
				continue
			}
			if _, compErr := o.agents.UpdateComputerAgentRuntime(compCtx, viewer.TenantID, viewer.ActorID, computer.ComputerID, AgentRuntimeUpdate{
				AgentID:                step.beforeAgent.AgentID,
				RuntimeType:            step.beforeAgent.RuntimeType,
				RuntimeModel:           step.beforeAgent.RuntimeModel,
				RuntimeReasoningEffort: step.beforeAgent.RuntimeReasoningEffort,
			}); compErr != nil {
				slog.Error("localhealth.compensate_agent_failed",
					"computer_id", computer.ComputerID,
					"knob_key", step.knobKey,
					"agent_id", step.beforeAgent.AgentID,
					"error", compErr,
				)
				failedKeys = appendUniqueStrings(failedKeys, step.knobKey)
			}
		}
	}
	return failedKeys
}

func (o *Orchestrator) compensateDaemonSnapshot(
	ctx context.Context,
	computer ComputerInfo,
	snapshotID, errDetail string,
) error {
	if o.daemon == nil || snapshotID == "" {
		return nil
	}
	compCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), defaultCompensateTimeout)
	defer cancel()
	if _, err := o.daemon.Dispatch(compCtx, computer, "local_health_finalize_snapshot", map[string]any{
		"computer_id":            computer.ComputerID,
		"snapshot_id":            snapshotID,
		"outcome":                "failed_compensate",
		"pending_agent_switches": []string{},
		"teamhub_after_state":    map[string]any{},
		"error_detail":           errDetail,
	}); err != nil {
		slog.Error("localhealth.compensate_daemon_snapshot_failed",
			"computer_id", computer.ComputerID,
			"snapshot_id", snapshotID,
			"error", err,
		)
		return err
	}
	return nil
}

func (o *Orchestrator) restoreTeamHubDiff(
	ctx context.Context,
	viewer ViewerContext,
	computer ComputerInfo,
	diff httpapi.LocalHealthParamDiff,
	beforeState *teamHubStateBundle,
	currentAgents map[string]ComputerAgentRecord,
) error {
	target := ""
	if diff.TargetId != nil {
		target = *diff.TargetId
	}
	switch {
	case strings.HasPrefix(diff.KnobKey, "teamhub.system_route:"):
		if o.routes == nil {
			return errors.New("system route store is unavailable")
		}
		kind := parseKnobKeyTarget(diff.KnobKey, "teamhub.system_route:", target)
		restore := SystemRouteRecord{
			WorkloadKind: kind,
			Mode:         string(httpapi.SystemModelRouteModeFollowAnotherMe),
		}
		if beforeState != nil {
			if saved, ok := beforeState.SystemRoutes[kind]; ok {
				restore = saved
				if restore.WorkloadKind == "" {
					restore.WorkloadKind = kind
				}
			}
		}
		_, err := o.routes.UpdateSystemRoute(ctx, viewer.AccountID, viewer.TenantID, restore)
		return err

	case strings.HasPrefix(diff.KnobKey, "teamhub.agent_reasoning_effort:"),
		strings.HasPrefix(diff.KnobKey, "teamhub.agent_model:"):
		if o.agents == nil {
			return errors.New("agent registry store is unavailable")
		}
		prefix := "teamhub.agent_reasoning_effort:"
		isModel := strings.HasPrefix(diff.KnobKey, "teamhub.agent_model:")
		if isModel {
			prefix = "teamhub.agent_model:"
		}
		agentID := parseKnobKeyTarget(diff.KnobKey, prefix, target)
		// Always start from live currentAgents[agentID] and mutate ONLY the field owned by diff.KnobKey
		// so untouched fields and skipped_drifted keys are never overwritten.
		cur, hasCur := currentAgents[agentID]
		restore := AgentRuntimeUpdate{
			AgentID:                agentID,
			RuntimeType:            cur.RuntimeType,
			RuntimeModel:           cur.RuntimeModel,
			RuntimeReasoningEffort: cur.RuntimeReasoningEffort,
		}
		var saved ComputerAgentRecord
		var hasSaved bool
		if beforeState != nil {
			saved, hasSaved = beforeState.Agents[agentID]
		}
		if !hasCur && hasSaved {
			restore.RuntimeType = saved.RuntimeType
			restore.RuntimeModel = saved.RuntimeModel
			restore.RuntimeReasoningEffort = saved.RuntimeReasoningEffort
		}
		if isModel {
			if hasSaved && strings.TrimSpace(saved.RuntimeModel) != "" {
				restore.RuntimeModel = saved.RuntimeModel
				if strings.TrimSpace(saved.RuntimeType) != "" {
					restore.RuntimeType = saved.RuntimeType
				}
			} else {
				restore.RuntimeModel = strings.TrimSpace(diff.BeforeValue)
			}
		} else {
			if hasSaved {
				restore.RuntimeReasoningEffort = saved.RuntimeReasoningEffort
			} else {
				restore.RuntimeReasoningEffort = strings.TrimSpace(diff.BeforeValue)
			}
		}
		deferred, err := o.agents.UpdateComputerAgentRuntime(ctx, viewer.TenantID, viewer.ActorID, computer.ComputerID, restore)
		if err != nil {
			return err
		}
		updated := cur
		updated.AgentID = agentID
		if deferred {
			updated.PendingRuntimeType = restore.RuntimeType
			updated.PendingRuntimeModel = restore.RuntimeModel
			updated.PendingReasoningEffort = restore.RuntimeReasoningEffort
		} else {
			updated.RuntimeType = restore.RuntimeType
			updated.RuntimeModel = restore.RuntimeModel
			updated.RuntimeReasoningEffort = restore.RuntimeReasoningEffort
		}
		currentAgents[agentID] = updated
		return nil
	default:
		return nil
	}
}

func (o *Orchestrator) broadcastRefresh(ctx context.Context, tenantID, computerID string) {
	if o.broadcaster != nil && tenantID != "" && computerID != "" {
		o.broadcaster.BroadcastLocalModelsRefresh(ctx, tenantID, computerID)
	}
}

func parseSystemRouteFromStep(workloadKind, defaultComputerID string, step sagaStep) SystemRouteRecord {
	route := SystemRouteRecord{
		WorkloadKind: workloadKind,
		Mode:         string(httpapi.SystemModelRouteModeFollowAnotherMe),
	}
	if step.Payload != nil {
		if m, _ := step.Payload["mode"].(string); strings.TrimSpace(m) != "" {
			route.Mode = strings.TrimSpace(m)
		}
		if cid, _ := step.Payload["computer_id"].(string); strings.TrimSpace(cid) != "" {
			route.ComputerID = strings.TrimSpace(cid)
		}
		if rt, _ := step.Payload["local_runtime_type"].(string); strings.TrimSpace(rt) != "" {
			route.LocalRuntimeType = strings.TrimSpace(rt)
		}
		if model, _ := step.Payload["runtime_model"].(string); strings.TrimSpace(model) != "" {
			route.RuntimeModel = strings.TrimSpace(model)
		}
		if effort, _ := step.Payload["runtime_reasoning_effort"].(string); strings.TrimSpace(effort) != "" {
			route.RuntimeReasoningEffort = strings.TrimSpace(effort)
		}
		if rawTemp, ok := step.Payload["runtime_temperature"].(float64); ok && rawTemp >= 0 && rawTemp <= 2 {
			temp := rawTemp
			route.RuntimeTemperature = &temp
		}
	}
	if route.Mode == string(httpapi.SystemModelRouteModeCustom) && route.ComputerID == "" {
		route.ComputerID = defaultComputerID
	}
	return route
}

func applyConflictFromEnvelope(env conflictEnvelope) *ApplyConflictError {
	code := httpapi.LocalHealthApplyConflictConfigDrifted
	retryable := false
	if strings.EqualFold(strings.TrimSpace(env.ConflictCode), string(httpapi.LocalHealthApplyConflictApplyInProgress)) {
		code = httpapi.LocalHealthApplyConflictApplyInProgress
		retryable = true
	}
	return &ApplyConflictError{
		Code:        code,
		Message:     nonEmptyOr(env.Message, "Tuning apply conflicted with current configuration state."),
		DriftedKeys: nonNilStrings(env.DriftedKeys),
		Retryable:   retryable,
	}
}

func rollbackConflictFromEnvelope(env conflictEnvelope) *RollbackConflictError {
	code := httpapi.LocalHealthRollbackConflictManualDriftDetected
	retryable := false
	if strings.EqualFold(strings.TrimSpace(env.ConflictCode), string(httpapi.LocalHealthRollbackConflictRollbackInProgress)) {
		code = httpapi.LocalHealthRollbackConflictRollbackInProgress
		retryable = true
	}
	return &RollbackConflictError{
		Code:        code,
		Message:     nonEmptyOr(env.Message, "Manual configuration edits were detected after tuning was applied."),
		DriftedKeys: nonNilStrings(env.DriftedKeys),
		Retryable:   retryable,
	}
}

func validDismissAction(a httpapi.LocalHealthDismissAction) bool {
	switch a {
	case httpapi.LocalHealthDismissActionSnooze,
		httpapi.LocalHealthDismissActionDismiss,
		httpapi.LocalHealthDismissActionMarkViewed:
		return true
	default:
		return false
	}
}

func copyRoutesMap(in map[string]SystemRouteRecord) map[string]SystemRouteRecord {
	out := make(map[string]SystemRouteRecord, len(in))
	for k, v := range in {
		if v.RuntimeTemperature != nil {
			temp := *v.RuntimeTemperature
			v.RuntimeTemperature = &temp
		}
		out[k] = v
	}
	return out
}

func copyAgentsMap(in map[string]ComputerAgentRecord) map[string]ComputerAgentRecord {
	out := make(map[string]ComputerAgentRecord, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}
