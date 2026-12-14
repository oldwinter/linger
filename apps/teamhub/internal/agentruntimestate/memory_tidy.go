package agentruntimestate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// DefaultMemoryTidyCooldown bounds how frequently manual memory tidy passes may
// be triggered for the same Agent.
const DefaultMemoryTidyCooldown = 60 * time.Second

// ErrMemoryTidyRateLimited reports that manual memory tidy was triggered again
// before the per-Agent cooldown elapsed.
var ErrMemoryTidyRateLimited = errors.New("memory tidy rate limit exceeded")

// ErrMemoryTidyUnavailable reports that no Node Services memory tidy trigger is
// configured or reachable.
var ErrMemoryTidyUnavailable = errors.New("memory tidy service is unavailable")

// MemoryTidyStatus reports the outcome of a manual Agent memory tidy request.
type MemoryTidyStatus string

const (
	// MemoryTidyStatusStarted means a memory consolidation pass was triggered.
	MemoryTidyStatusStarted MemoryTidyStatus = "started"
	// MemoryTidyStatusAlreadyRunning means a consolidation pass is already running.
	MemoryTidyStatusAlreadyRunning MemoryTidyStatus = "already_running"
	// MemoryTidyStatusRateLimited means the per-Agent cooldown has not elapsed.
	MemoryTidyStatusRateLimited MemoryTidyStatus = "rate_limited"
	// MemoryTidyStatusNoOp means no pending memory work required consolidation.
	MemoryTidyStatusNoOp MemoryTidyStatus = "noop"
)

// MemoryTidyTarget identifies the resolved Agent authorized for a tidy pass.
type MemoryTidyTarget struct {
	TenantID          string
	AgentActorID      string
	AgentManagementID string
}

// MemoryTidyTriggerResult is returned by the downstream Agent Service tidy call.
type MemoryTidyTriggerResult struct {
	Status            MemoryTidyStatus `json:"status"`
	Message           string           `json:"message"`
	RetryAfterSeconds int              `json:"retry_after_seconds,omitempty"`
}

// MemoryTidyResult is returned by TeamHub's memory tidy coordinator.
type MemoryTidyResult struct {
	AgentActorID      string           `json:"agent_actor_id"`
	Status            MemoryTidyStatus `json:"status"`
	Message           string           `json:"message"`
	RetryAfterSeconds int              `json:"retry_after_seconds,omitempty"`
}

// MemoryTidyTrigger dispatches a memory consolidation pass for one Agent to
// Node Services.
type MemoryTidyTrigger func(ctx context.Context, agentManagementID string) (MemoryTidyTriggerResult, error)

// ResolveMemoryTidyTarget resolves the target Agent for a manual memory tidy
// request and enforces strict same-Tenant / same-Sponsor / active-Room-member /
// non-external-taint isolation when targetAgentActorID names a specialist Agent
// other than the caller.
func (s *Service) ResolveMemoryTidyTarget(
	ctx context.Context,
	tenantID, callerAgentActorID, callerSponsorActorID, roomID, targetAgentActorID string,
) (MemoryTidyTarget, error) {
	tenantID = strings.TrimSpace(tenantID)
	callerAgentActorID = strings.TrimSpace(callerAgentActorID)
	callerSponsorActorID = strings.TrimSpace(callerSponsorActorID)
	roomID = strings.TrimSpace(roomID)
	targetAgentActorID = strings.TrimSpace(targetAgentActorID)
	if tenantID == "" || callerAgentActorID == "" ||
		hasInvalidMemoryTidyID(tenantID) || hasInvalidMemoryTidyID(callerAgentActorID) ||
		(callerSponsorActorID != "" && hasInvalidMemoryTidyID(callerSponsorActorID)) ||
		(roomID != "" && hasInvalidMemoryTidyID(roomID)) ||
		(targetAgentActorID != "" && hasInvalidMemoryTidyID(targetAgentActorID)) {
		return MemoryTidyTarget{}, ErrInvalid
	}
	var db store.DBTX
	if s != nil {
		if s.memoryTidyDB != nil {
			db = s.memoryTidyDB
		} else if s.pool != nil {
			db = s.pool
		}
	}
	if db == nil {
		return MemoryTidyTarget{}, ErrMemoryTidyUnavailable
	}
	queries := store.New(db)
	resolvedActorID := callerAgentActorID
	crossAgent := false
	if targetAgentActorID != "" && targetAgentActorID != callerAgentActorID {
		if callerSponsorActorID == "" || roomID == "" {
			return MemoryTidyTarget{}, ErrMemoryForbidden
		}
		callerMember, err := queries.IsActiveRoomMember(ctx, store.IsActiveRoomMemberParams{
			RoomID:   roomID,
			TenantID: tenantID,
			ActorID:  callerAgentActorID,
		})
		if err != nil {
			return MemoryTidyTarget{}, err
		}
		if !callerMember {
			return MemoryTidyTarget{}, ErrMemoryForbidden
		}
		sponsorMemberParams := store.IsActiveRoomMemberParams{
			RoomID:   roomID,
			TenantID: tenantID,
			ActorID:  callerSponsorActorID,
		}
		sponsorMember, err := queries.IsActiveRoomMember(ctx, sponsorMemberParams)
		if err != nil {
			return MemoryTidyTarget{}, err
		}
		if !sponsorMember {
			return MemoryTidyTarget{}, ErrMemoryForbidden
		}
		_, linkErr := queries.FindActiveNonOwnerExternalLinkForContext(ctx, store.FindActiveNonOwnerExternalLinkForContextParams{
			TenantID:     tenantID,
			AgentActorID: callerAgentActorID,
			RoomID:       roomID,
		})
		if linkErr == nil {
			return MemoryTidyTarget{}, ErrMemoryForbidden
		}
		if !errors.Is(linkErr, pgx.ErrNoRows) {
			return MemoryTidyTarget{}, linkErr
		}
		resolvedActorID = targetAgentActorID
		crossAgent = true
	}
	regParams := store.GetAgentRegistrationByActorParams{
		ActorID:  resolvedActorID,
		TenantID: tenantID,
	}
	reg, err := queries.GetAgentRegistrationByActor(ctx, regParams)
	if errors.Is(err, pgx.ErrNoRows) {
		if crossAgent {
			return MemoryTidyTarget{}, ErrMemoryForbidden
		}
		return MemoryTidyTarget{}, ErrNotFound
	}
	if err != nil {
		return MemoryTidyTarget{}, err
	}
	if reg.Status != "active" {
		if crossAgent {
			return MemoryTidyTarget{}, ErrMemoryForbidden
		}
		return MemoryTidyTarget{}, ErrConflict
	}
	if crossAgent && (reg.AgentType != "general" || reg.CreatedByActorID != callerSponsorActorID) {
		return MemoryTidyTarget{}, ErrMemoryForbidden
	}
	managementID := strings.TrimSpace(reg.AgentManagementID.String)
	if !reg.AgentManagementID.Valid || managementID == "" {
		return MemoryTidyTarget{}, ErrMemoryTidyUnavailable
	}
	return MemoryTidyTarget{
		TenantID:          tenantID,
		AgentActorID:      reg.ActorID,
		AgentManagementID: managementID,
	}, nil
}

func hasInvalidMemoryTidyID(value string) bool {
	if !utf8.ValidString(value) || len(value) > 128 {
		return true
	}
	for _, r := range value {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

// MemoryTidyCoordinator enforces per-Agent concurrent deduplication and
// cooldown rate limiting around manual memory tidy triggers.
type MemoryTidyCoordinator struct {
	mu            sync.Mutex
	inFlight      map[string]bool
	lastTriggered map[string]time.Time
	cooldown      time.Duration
	now           func() time.Time
	trigger       MemoryTidyTrigger
}

// NewMemoryTidyCoordinator builds a MemoryTidyCoordinator using trigger and
// cooldown (defaulting to DefaultMemoryTidyCooldown when <= 0).
func NewMemoryTidyCoordinator(trigger MemoryTidyTrigger, cooldown time.Duration) *MemoryTidyCoordinator {
	if cooldown <= 0 {
		cooldown = DefaultMemoryTidyCooldown
	}
	return &MemoryTidyCoordinator{
		inFlight:      make(map[string]bool),
		lastTriggered: make(map[string]time.Time),
		cooldown:      cooldown,
		now:           func() time.Time { return time.Now().UTC() },
		trigger:       trigger,
	}
}

// SetClock overrides the clock used for cooldown evaluation in unit tests.
func (c *MemoryTidyCoordinator) SetClock(now func() time.Time) {
	if c == nil || now == nil {
		return
	}
	c.mu.Lock()
	c.now = now
	c.mu.Unlock()
}

// Tidy triggers one manual memory consolidation pass for target with
// concurrent deduplication (already_running) and per-Agent cooldown protection.
func (c *MemoryTidyCoordinator) Tidy(ctx context.Context, target MemoryTidyTarget) (MemoryTidyResult, error) {
	if c == nil || c.trigger == nil {
		return MemoryTidyResult{}, ErrMemoryTidyUnavailable
	}
	agentMgmtID := strings.TrimSpace(target.AgentManagementID)
	if agentMgmtID == "" || strings.TrimSpace(target.AgentActorID) == "" {
		return MemoryTidyResult{}, ErrInvalid
	}

	c.mu.Lock()
	now := c.now().UTC()
	if c.inFlight[agentMgmtID] {
		c.mu.Unlock()
		return MemoryTidyResult{
			AgentActorID: target.AgentActorID,
			Status:       MemoryTidyStatusAlreadyRunning,
			Message:      "Memory tidy is already running for this Agent.",
		}, nil
	}
	if last, ok := c.lastTriggered[agentMgmtID]; ok {
		if remaining := c.cooldown - now.Sub(last); remaining > 0 {
			retrySec := int(math.Ceil(remaining.Seconds()))
			if retrySec < 1 {
				retrySec = 1
			}
			c.mu.Unlock()
			return MemoryTidyResult{
				AgentActorID:      target.AgentActorID,
				Status:            MemoryTidyStatusRateLimited,
				Message:           fmt.Sprintf("Memory tidy was recently triggered; retry after %d seconds.", retrySec),
				RetryAfterSeconds: retrySec,
			}, ErrMemoryTidyRateLimited
		}
	}
	c.inFlight[agentMgmtID] = true
	c.mu.Unlock()

	defer func() {
		c.mu.Lock()
		delete(c.inFlight, agentMgmtID)
		c.mu.Unlock()
	}()

	res, err := c.trigger(ctx, agentMgmtID)
	if err != nil {
		return MemoryTidyResult{}, err
	}
	status := res.Status
	if status == "" {
		status = MemoryTidyStatusStarted
	}
	msg := strings.TrimSpace(res.Message)
	if msg == "" {
		switch status {
		case MemoryTidyStatusAlreadyRunning:
			msg = "Memory tidy is already running for this Agent."
		case MemoryTidyStatusRateLimited:
			msg = "Memory tidy is rate limited; retry shortly."
		case MemoryTidyStatusNoOp:
			msg = "Agent memory is already tidy; no consolidation needed."
		default:
			msg = "Memory tidy consolidation started."
		}
	}
	if status == MemoryTidyStatusStarted {
		c.mu.Lock()
		c.lastTriggered[agentMgmtID] = c.now().UTC()
		c.mu.Unlock()
	}
	out := MemoryTidyResult{
		AgentActorID:      target.AgentActorID,
		Status:            status,
		Message:           msg,
		RetryAfterSeconds: res.RetryAfterSeconds,
	}
	if status == MemoryTidyStatusRateLimited {
		if out.RetryAfterSeconds < 1 {
			out.RetryAfterSeconds = int(math.Ceil(c.cooldown.Seconds()))
		}
		return out, ErrMemoryTidyRateLimited
	}
	return out, nil
}

// NewHTTPMemoryTidyTrigger returns a MemoryTidyTrigger backed by Node Services'
// internal POST /v1/agents/{agentId}/memory:tidy endpoint.
func NewHTTPMemoryTidyTrigger(nodeServicesURL, internalToken string, client *http.Client) MemoryTidyTrigger {
	baseURL := strings.TrimRight(strings.TrimSpace(nodeServicesURL), "/")
	token := strings.TrimSpace(internalToken)
	if baseURL == "" || token == "" {
		return nil
	}
	if client == nil {
		client = &http.Client{
			Timeout: 30 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	return func(ctx context.Context, agentManagementID string) (MemoryTidyTriggerResult, error) {
		endpoint := fmt.Sprintf("%s/v1/agents/%s/memory:tidy", baseURL, url.PathEscape(agentManagementID))
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader([]byte("{}")))
		if err != nil {
			return MemoryTidyTriggerResult{}, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")

		resp, err := client.Do(req)
		if err != nil {
			return MemoryTidyTriggerResult{}, fmt.Errorf("%w: %w", ErrMemoryTidyUnavailable, err)
		}
		defer func() { _ = resp.Body.Close() }()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
		if resp.StatusCode == http.StatusTooManyRequests {
			var parsed MemoryTidyTriggerResult
			_ = json.Unmarshal(body, &parsed)
			parsed.Status = MemoryTidyStatusRateLimited
			if parsed.RetryAfterSeconds < 1 {
				parsed.RetryAfterSeconds = int(DefaultMemoryTidyCooldown.Seconds())
			}
			return parsed, nil
		}
		if resp.StatusCode == http.StatusNotFound {
			return MemoryTidyTriggerResult{}, ErrNotFound
		}
		if resp.StatusCode == http.StatusServiceUnavailable {
			return MemoryTidyTriggerResult{}, ErrMemoryTidyUnavailable
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return MemoryTidyTriggerResult{}, fmt.Errorf("agent service memory tidy failed with status %d", resp.StatusCode)
		}
		var parsed MemoryTidyTriggerResult
		if err := json.Unmarshal(body, &parsed); err != nil {
			return MemoryTidyTriggerResult{}, fmt.Errorf("decode memory tidy response: %w", err)
		}
		return parsed, nil
	}
}
