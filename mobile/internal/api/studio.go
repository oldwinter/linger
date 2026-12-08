package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// ErrStudioTimelapseUnavailable is returned when the connected host responds
// HTTP 404 for GET /v0/tenants/{tenantId}/studio/timelapse (for example, on
// older Companion/Gateway builds prior to Wave 0 allowlist updates).
var ErrStudioTimelapseUnavailable = errors.New("api: live studio timelapse endpoint unavailable")

// StudioAgentState represents the unified seven-state lifecycle status shared
// across Live Studio, Pocket Handoff, and Bot FM.
type StudioAgentState string

const (
	StudioAgentStateIdle         StudioAgentState = "idle"
	StudioAgentStateWorking      StudioAgentState = "working"
	StudioAgentStateLookAround   StudioAgentState = "look_around"
	StudioAgentStateNeedsYou     StudioAgentState = "needs_you"
	StudioAgentStateError        StudioAgentState = "error"
	StudioAgentStateWaitingQuota StudioAgentState = "waiting_quota"
	StudioAgentStateDone         StudioAgentState = "done"
)

// IsActive reports whether the agent is currently performing visible live work
// or waiting on a user/quota/error condition (anything other than idle).
func (s StudioAgentState) IsActive() bool {
	return s != "" && s != StudioAgentStateIdle
}

// StudioLighting describes the ambient lighting mode of the 2.5D studio stage.
type StudioLighting string

const (
	StudioLightingDay            StudioLighting = "day"
	StudioLightingNightQuotaWait StudioLighting = "night_quota_wait"
)

// LiveStudioAgentEntry describes one agent workstation in GET /studio/snapshot.
type LiveStudioAgentEntry struct {
	ActorID       string           `json:"actor_id"`
	DisplayName   string           `json:"display_name"`
	AvatarKey     string           `json:"avatar_key"`
	Role          string           `json:"role,omitempty"`
	State         StudioAgentState `json:"state"`
	ActivityLabel string           `json:"activity_label,omitempty"`
	RoomID        string           `json:"room_id,omitempty"`
	WorkItemID    string           `json:"work_item_id,omitempty"`
	DecisionID    string           `json:"decision_id,omitempty"`
	ErrorStreak   int              `json:"error_streak"`
	Compacting    bool             `json:"compacting"`
	QuotaResetAt  *time.Time       `json:"quota_reset_at,omitempty"`
	UpdatedAt     *time.Time       `json:"updated_at,omitempty"`
}

// LiveStudioHandoffEdgeKind distinguishes protocol-level vs recent paper-airplane handoffs.
type LiveStudioHandoffEdgeKind string

const (
	LiveStudioHandoffEdgeKindProtocol      LiveStudioHandoffEdgeKind = "protocol"
	LiveStudioHandoffEdgeKindRecentHandoff LiveStudioHandoffEdgeKind = "recent_handoff"
)

// LiveStudioHandoffEdge describes a directed collaboration arc between two agents.
type LiveStudioHandoffEdge struct {
	FromActorID string                    `json:"from_actor_id"`
	ToActorID   string                    `json:"to_actor_id"`
	RoomID      string                    `json:"room_id"`
	Label       string                    `json:"label,omitempty"`
	Kind        LiveStudioHandoffEdgeKind `json:"kind"`
	OccurredAt  *time.Time                `json:"occurred_at,omitempty"`
}

// LiveStudioSnapshotResponse mirrors GET /v0/tenants/{tenantId}/studio/snapshot.
type LiveStudioSnapshotResponse struct {
	GeneratedAt    time.Time               `json:"generated_at"`
	StudioLighting StudioLighting          `json:"studio_lighting"`
	QuotaResetAt   *time.Time              `json:"quota_reset_at,omitempty"`
	Agents         []LiveStudioAgentEntry  `json:"agents"`
	HandoffEdges   []LiveStudioHandoffEdge `json:"handoff_edges"`
}

// ActiveAgentCount counts agents whose state is active (non-idle) or compacting.
func (r LiveStudioSnapshotResponse) ActiveAgentCount() int {
	n := 0
	for _, a := range r.Agents {
		if a.State.IsActive() || a.Compacting {
			n++
		}
	}
	return n
}

// LiveStudioTimelapseEventKind mirrors the 8 structured timelapse beat kinds.
type LiveStudioTimelapseEventKind string

const (
	LiveStudioTimelapseEventKindWorking      LiveStudioTimelapseEventKind = "working"
	LiveStudioTimelapseEventKindHandoff      LiveStudioTimelapseEventKind = "handoff"
	LiveStudioTimelapseEventKindLookAround   LiveStudioTimelapseEventKind = "look_around"
	LiveStudioTimelapseEventKindNeedsYou     LiveStudioTimelapseEventKind = "needs_you"
	LiveStudioTimelapseEventKindError        LiveStudioTimelapseEventKind = "error"
	LiveStudioTimelapseEventKindCompacting   LiveStudioTimelapseEventKind = "compacting"
	LiveStudioTimelapseEventKindWaitingQuota LiveStudioTimelapseEventKind = "waiting_quota"
	LiveStudioTimelapseEventKindDone         LiveStudioTimelapseEventKind = "done"
)

// LiveStudioTimelapseSummary carries the Act 3 morning report metrics.
type LiveStudioTimelapseSummary struct {
	ActiveDurationSec  int      `json:"active_duration_sec"`
	CompletedWorkItems int      `json:"completed_work_items"`
	MergedPRs          int      `json:"merged_prs"`
	LookAroundSweeps   int      `json:"look_around_sweeps"`
	QuotaWaits         int      `json:"quota_waits"`
	LocalSavingsUSD    *float64 `json:"local_savings_usd,omitempty"`
}

// LiveStudioTimelapseEvent describes one chronological overnight studio event.
type LiveStudioTimelapseEvent struct {
	ID            string                       `json:"id"`
	OccurredAt    time.Time                    `json:"occurred_at"`
	ActorID       string                       `json:"actor_id"`
	DisplayName   string                       `json:"display_name"`
	AvatarKey     string                       `json:"avatar_key"`
	EventKind     LiveStudioTimelapseEventKind `json:"event_kind"`
	Label         string                       `json:"label"`
	RedactedLabel string                       `json:"redacted_label"`
	TargetActorID string                       `json:"target_actor_id,omitempty"`
}

// LiveStudioTimelapseResponse mirrors GET /v0/tenants/{tenantId}/studio/timelapse.
type LiveStudioTimelapseResponse struct {
	WindowStart time.Time                  `json:"window_start"`
	WindowEnd   time.Time                  `json:"window_end"`
	Redacted    bool                       `json:"redacted"`
	Summary     LiveStudioTimelapseSummary `json:"summary"`
	Events      []LiveStudioTimelapseEvent `json:"events"`
}

// LiveStudioTimelapseOptions controls the time window and redaction query flags.
// By default (zero value), redact=true is sent for privacy-safe presentation.
type LiveStudioTimelapseOptions struct {
	From     time.Time
	To       time.Time
	Unredact bool
}

// GetLiveStudioSnapshot fetches the unified 7-state Live Studio snapshot via
// GET /v0/tenants/{tenantId}/studio/snapshot.
func (c *Client) GetLiveStudioSnapshot(ctx context.Context, tenantID string) (LiveStudioSnapshotResponse, error) {
	var out LiveStudioSnapshotResponse
	tenantID = strings.TrimSpace(tenantID)
	if tenantID == "" {
		return out, errors.New("api: tenantID is required")
	}
	path := fmt.Sprintf("/v0/tenants/%s/studio/snapshot", url.PathEscape(tenantID))
	err := c.DoJSON(ctx, http.MethodGet, path, nil, &out)
	return out, err
}

// GetLiveStudioTimelapse fetches the zero-LLM overnight timelapse timeline via
// GET /v0/tenants/{tenantId}/studio/timelapse.
// It always defaults to redact=true; redact=false is requested only when
// opts.Unredact is explicitly true. HTTP 404 responses are wrapped with
// ErrStudioTimelapseUnavailable so the UI can degrade cleanly to sample preview.
func (c *Client) GetLiveStudioTimelapse(ctx context.Context, tenantID string, opts LiveStudioTimelapseOptions) (LiveStudioTimelapseResponse, error) {
	var out LiveStudioTimelapseResponse
	tenantID = strings.TrimSpace(tenantID)
	if tenantID == "" {
		return out, errors.New("api: tenantID is required")
	}
	q := url.Values{}
	if !opts.From.IsZero() {
		q.Set("from", opts.From.UTC().Format(time.RFC3339))
	}
	if !opts.To.IsZero() {
		q.Set("to", opts.To.UTC().Format(time.RFC3339))
	}
	if opts.Unredact {
		q.Set("redact", "false")
	} else {
		q.Set("redact", "true")
	}
	path := fmt.Sprintf("/v0/tenants/%s/studio/timelapse%s", url.PathEscape(tenantID), BuildQuery(q))
	if err := c.DoJSON(ctx, http.MethodGet, path, nil, &out); err != nil {
		var apiErr *APIError
		if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound {
			return out, fmt.Errorf("%w: %w", ErrStudioTimelapseUnavailable, err)
		}
		return out, err
	}
	// Never display $0.00 savings: defensively strip non-positive values.
	if out.Summary.LocalSavingsUSD != nil && *out.Summary.LocalSavingsUSD <= 0 {
		out.Summary.LocalSavingsUSD = nil
	}
	return out, nil
}
