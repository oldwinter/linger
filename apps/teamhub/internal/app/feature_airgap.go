package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type localRuntimeModules struct {
	mu       sync.RWMutex
	disabled map[string]bool
}

func (m *localRuntimeModules) isDisabled(id string) bool {
	if m == nil {
		return false
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.disabled[id]
}

func (m *localRuntimeModules) listDisabled() []string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]string, 0, len(m.disabled))
	for id, off := range m.disabled {
		if off {
			out = append(out, id)
		}
	}
	slices.Sort(out)
	return out
}

func (m *localRuntimeModules) setDisabled(ids []string) []string {
	next := make(map[string]bool, len(ids))
	for _, raw := range ids {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || len(trimmed) > 64 {
			continue
		}
		next[trimmed] = true
	}
	m.mu.Lock()
	m.disabled = next
	m.mu.Unlock()
	return m.listDisabled()
}

type nodeServicesAirgapReply struct {
	Enabled        bool                    `json:"enabled"`
	BlockedCount   int64                   `json:"blocked_count"`
	Events         []networkactivity.Event `json:"events"`
	ActivityEvents []networkactivity.Event `json:"activity_events,omitempty"`
}

func airgapHonestBoundary() api.AirgapHonestBoundary {
	return api.AirgapHonestBoundary{
		Enforced: []string{
			"electron_sessions",
			"desktop_updaters",
			"teamhub_outbound",
			"node_services_outbound",
			"daemon_proxies",
			"cloud_model_preflight",
		},
		NotEnforced: []string{
			"unmanaged_shell_subprocesses",
			"external_os_apps",
		},
	}
}

const (
	nodeServicesLoopbackTimeout         = 1500 * time.Millisecond
	nodeServicesLoopbackMaxIdleConns    = 16
	nodeServicesLoopbackMaxIdlePerHost  = 8
	nodeServicesLoopbackIdleConnTimeout = 60 * time.Second
	nodeServicesLoopbackDrainLimit      = 64 << 10
)

type nodeServicesAirgapSnapshot struct {
	status       api.AirgapEnforcementStatus
	blockedCount int64
	events       []networkactivity.Event
}

func newNodeServicesLoopbackClient() *http.Client {
	client := netaddr.NewHTTPClient(netaddr.ClientOptions{
		Policy:  netaddr.PolicyLoopbackOnly,
		Timeout: nodeServicesLoopbackTimeout,
	})
	if transport, ok := client.Transport.(*http.Transport); ok {
		transport.MaxIdleConns = nodeServicesLoopbackMaxIdleConns
		transport.MaxIdleConnsPerHost = nodeServicesLoopbackMaxIdlePerHost
		transport.IdleConnTimeout = nodeServicesLoopbackIdleConnTimeout
	}
	return client
}

func (a *App) nodeServicesLoopbackClient() *http.Client {
	if client := a.nodeServicesLoopbackHTTP.Load(); client != nil {
		return client
	}
	a.nodeServicesLoopbackOnce.Do(func() {
		a.nodeServicesLoopbackHTTP.Store(newNodeServicesLoopbackClient())
	})
	return a.nodeServicesLoopbackHTTP.Load()
}

func (a *App) closeNodeServicesLoopbackClient() {
	if client := a.nodeServicesLoopbackHTTP.Load(); client != nil {
		client.CloseIdleConnections()
	}
}

func drainResponseBody(body io.Reader) {
	if body == nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(body, nodeServicesLoopbackDrainLimit))
}

func (a *App) syncNodeServicesAirgap(ctx context.Context, method string, payload any) (api.AirgapEnforcementStatus, int64, []networkactivity.Event) {
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		if airgap.Enabled() {
			return api.AirgapEnforcementStatusUnreachable, 0, nil
		}
		return api.AirgapEnforcementStatusInactive, 0, nil
	}
	if method == http.MethodGet && payload == nil {
		if ctx.Err() != nil {
			return api.AirgapEnforcementStatusUnreachable, 0, nil
		}
		ch := a.airgapGetFlight.DoChan(baseURL, func() (any, error) {
			execCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), nodeServicesLoopbackTimeout)
			defer cancel()
			status, blocked, events := a.doNodeServicesAirgapRequest(execCtx, baseURL, token, http.MethodGet, nil)
			return nodeServicesAirgapSnapshot{
				status:       status,
				blockedCount: blocked,
				events:       events,
			}, nil
		})
		select {
		case <-ctx.Done():
			return api.AirgapEnforcementStatusUnreachable, 0, nil
		case res := <-ch:
			if res.Err != nil {
				return api.AirgapEnforcementStatusUnreachable, 0, nil
			}
			snap := res.Val.(nodeServicesAirgapSnapshot)
			return snap.status, snap.blockedCount, slices.Clone(snap.events)
		}
	}
	a.airgapGetFlight.Forget(baseURL)
	callCtx, cancel := context.WithTimeout(ctx, nodeServicesLoopbackTimeout)
	defer cancel()
	status, blocked, events := a.doNodeServicesAirgapRequest(callCtx, baseURL, token, method, payload)
	a.airgapGetFlight.Forget(baseURL)
	return status, blocked, events
}

func (a *App) doNodeServicesAirgapRequest(ctx context.Context, baseURL, token, method string, payload any) (api.AirgapEnforcementStatus, int64, []networkactivity.Event) {
	var bodyReader *bytes.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			return api.AirgapEnforcementStatusUnreachable, 0, nil
		}
		bodyReader = bytes.NewReader(encoded)
	} else {
		bodyReader = bytes.NewReader(nil)
	}
	req, err := http.NewRequestWithContext(ctx, method, baseURL+"/internal/v1/local/airgap", bodyReader)
	if err != nil {
		return api.AirgapEnforcementStatusUnreachable, 0, nil
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := a.nodeServicesLoopbackClient().Do(req)
	if err != nil {
		return api.AirgapEnforcementStatusUnreachable, 0, nil
	}
	defer func() {
		drainResponseBody(resp.Body)
		_ = resp.Body.Close()
	}()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return api.AirgapEnforcementStatusUnreachable, 0, nil
	}
	var parsed nodeServicesAirgapReply
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil {
		return api.AirgapEnforcementStatusUnreachable, 0, nil
	}
	status := api.AirgapEnforcementStatusInactive
	if parsed.Enabled {
		status = api.AirgapEnforcementStatusActive
	}
	combined := make([]networkactivity.Event, 0, len(parsed.Events)+len(parsed.ActivityEvents))
	combined = append(combined, parsed.Events...)
	combined = append(combined, parsed.ActivityEvents...)
	return status, parsed.BlockedCount, combined
}

func (a *App) syncNodeServicesRuntimeModules(ctx context.Context, disabled []string) {
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		return
	}
	encoded, err := json.Marshal(map[string]any{"disabled_ids": disabled})
	if err != nil {
		return
	}
	callCtx, cancel := context.WithTimeout(ctx, nodeServicesLoopbackTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(callCtx, http.MethodPut, baseURL+"/internal/v1/local/runtime-modules", bytes.NewReader(encoded))
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.nodeServicesLoopbackClient().Do(req)
	if err != nil {
		return
	}
	drainResponseBody(resp.Body)
	_ = resp.Body.Close()
}

func (a *App) clearNodeServicesAirgapEvents(ctx context.Context) {
	baseURL := strings.TrimRight(strings.TrimSpace(a.cfg.NodeServicesURL), "/")
	token := strings.TrimSpace(a.cfg.NodeServicesInternalToken)
	if baseURL == "" || token == "" {
		return
	}
	a.airgapGetFlight.Forget(baseURL)
	callCtx, cancel := context.WithTimeout(ctx, 1000*time.Millisecond)
	defer cancel()
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, baseURL+"/internal/v1/local/airgap/clear", nil)
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := a.nodeServicesLoopbackClient().Do(req)
	if err != nil {
		return
	}
	drainResponseBody(resp.Body)
	_ = resp.Body.Close()
	a.airgapGetFlight.Forget(baseURL)
}

func (a *App) buildAirgapStatus(ctx context.Context, nodeStatus api.AirgapEnforcementStatus, nodeBlocked int64) api.AirgapStatus {
	snap := airgap.Snapshot()
	teamhubStatus := api.AirgapEnforcementStatusInactive
	if snap.Enabled {
		teamhubStatus = api.AirgapEnforcementStatusActive
	}
	var updatedAt *string
	if snap.UpdatedAt != "" {
		v := snap.UpdatedAt
		updatedAt = &v
	}
	var source *string
	if snap.Source != "" {
		v := snap.Source
		source = &v
	}
	return api.AirgapStatus{
		Enabled:      snap.Enabled,
		UpdatedAt:    updatedAt,
		Source:       source,
		BlockedCount: snap.BlockedCount + nodeBlocked,
		Enforcement: api.AirgapEnforcementMap{
			Teamhub:      teamhubStatus,
			NodeServices: nodeStatus,
		},
		HonestBoundary: airgapHonestBoundary(),
	}
}

func (a *App) getLocalAirgapStatus(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if !localDisplay(c.Request) {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Air-Gapped Mode control is available on this computer only")
		return
	}
	nodeStatus, nodeBlocked, _ := a.syncNodeServicesAirgap(c.Request.Context(), http.MethodGet, nil)
	snap := airgap.Snapshot()
	if nodeStatus != api.AirgapEnforcementStatusUnreachable {
		desired := api.AirgapEnforcementStatusInactive
		if snap.Enabled {
			desired = api.AirgapEnforcementStatusActive
		}
		if nodeStatus != desired {
			source := snap.Source
			if source == "" {
				source = "teamhub"
			}
			nodeStatus, nodeBlocked, _ = a.syncNodeServicesAirgap(c.Request.Context(), http.MethodPut, map[string]any{
				"enabled":     snap.Enabled,
				"source":      source,
				"generation":  snap.Generation,
				"instance_id": snap.InstanceID,
			})
		}
	}
	c.JSON(http.StatusOK, a.buildAirgapStatus(c.Request.Context(), nodeStatus, nodeBlocked))
}

func (a *App) setLocalAirgapStatus(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if !localDisplay(c.Request) {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Air-Gapped Mode control is available on this computer only")
		return
	}
	var input api.AirgapToggleRequest
	if decodeJSON(c, &input) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid Air-Gapped Mode toggle payload")
		return
	}
	source := "ui"
	if input.Source != nil && strings.TrimSpace(string(*input.Source)) != "" {
		source = strings.TrimSpace(string(*input.Source))
	}
	if !input.Enabled {
		if locked, tenantID, p, hasPrincipal := a.enterpriseStrictAirgapPolicyLocked(c); locked {
			if a.enterprise != nil && tenantID != "" {
				var actor ent.AuditActor
				if hasPrincipal {
					actor = enterpriseActorFromPrincipal(c, p)
				}
				a.enterprise.RecordEventBestEffort(c.Request.Context(), ent.AppendAuditInput{
					OrgID:      p.OrgID,
					TenantID:   tenantID,
					Category:   "policy",
					Action:     "policy.violation_blocked",
					Outcome:    "denied",
					Severity:   "warning",
					Actor:      actor,
					TargetType: "enterprise_security_policy",
					TargetID:   "airgap_zero_egress",
					Metadata: map[string]any{
						"field":             "airgap_zero_egress",
						"reason_code":       "strict_airgap_locked",
						"requested_enabled": false,
						"source":            source,
					},
				})
			}
			a.writeEnterpriseError(c, "enforce strict airgap policy", &ent.PolicyViolationError{
				Field:  "airgap_zero_egress",
				Reason: "air-gapped mode is locked by organization strict_airgap security policy",
			})
			return
		}
	}
	snap, err := airgap.SetEnabled(input.Enabled, source, a.cfg.AirgapHome != "")
	if err != nil {
		a.writeError(c, http.StatusInternalServerError, "INTERNAL_ERROR", "Could not persist Air-Gapped Mode state")
		return
	}
	a.syncMobileRelays(c.Request.Context())
	seq := a.airgapSyncSeq.Add(1)
	nodeStatus, nodeBlocked, _ := a.syncNodeServicesAirgap(c.Request.Context(), http.MethodPut, map[string]any{
		"enabled":     snap.Enabled,
		"source":      source,
		"generation":  snap.Generation,
		"instance_id": snap.InstanceID,
	})
	if nodeStatus == api.AirgapEnforcementStatusUnreachable {
		a.scheduleNodeServicesAirgapRetry(seq, input.Enabled, source)
	}
	c.JSON(http.StatusOK, a.buildAirgapStatus(c.Request.Context(), nodeStatus, nodeBlocked))
}

func (a *App) scheduleNodeServicesAirgapRetry(seq uint64, enabled bool, source string) {
	if strings.TrimSpace(a.cfg.NodeServicesURL) == "" || strings.TrimSpace(a.cfg.NodeServicesInternalToken) == "" {
		return
	}
	baseCtx := a.streamsDone
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	go func() {
		delays := []time.Duration{
			200 * time.Millisecond,
			500 * time.Millisecond,
			1 * time.Second,
			2 * time.Second,
			5 * time.Second,
		}
		for _, wait := range delays {
			timer := time.NewTimer(wait)
			select {
			case <-baseCtx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			if a.airgapSyncSeq.Load() != seq {
				return
			}
			snap := airgap.Snapshot()
			desiredEnabled := enabled
			desiredSource := source
			if snap.Enabled != enabled {
				desiredEnabled = snap.Enabled
				if snap.Source != "" {
					desiredSource = snap.Source
				}
			}
			status, _, _ := a.syncNodeServicesAirgap(baseCtx, http.MethodPut, map[string]any{
				"enabled":     desiredEnabled,
				"source":      desiredSource,
				"generation":  snap.Generation,
				"instance_id": snap.InstanceID,
			})
			if status != api.AirgapEnforcementStatusUnreachable {
				return
			}
		}
	}()
}

func (a *App) getLocalRuntimeModules(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if !localDisplay(c.Request) {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Runtime module controls are available on this computer only")
		return
	}
	c.JSON(http.StatusOK, api.LocalRuntimeModulesState{
		DisabledIds: a.runtimeModules.listDisabled(),
	})
}

func (a *App) setLocalRuntimeModules(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if !localDisplay(c.Request) {
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Runtime module controls are available on this computer only")
		return
	}
	var input api.LocalRuntimeModulesUpdateRequest
	if decodeJSON(c, &input) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid runtime modules update payload")
		return
	}
	disabled := a.runtimeModules.setDisabled(input.DisabledIds)
	if a.externalChannelTunnel != nil {
		a.externalChannelTunnel.SetDisabled(a.runtimeModules.isDisabled("external-connectors"))
	}
	a.syncNodeServicesRuntimeModules(c.Request.Context(), disabled)
	c.JSON(http.StatusOK, api.LocalRuntimeModulesState{
		DisabledIds: disabled,
	})
}

func (a *App) enterpriseStrictAirgapPolicyLocked(c *gin.Context) (bool, string, principal, bool) {
	if !a.cfg.Enterprise.Mode {
		return false, "", principal{}, false
	}
	var p principal
	var hasPrincipal bool
	if raw, ok := c.Get(principalKey); ok {
		if typed, typedOK := raw.(principal); typedOK {
			p = typed
			hasPrincipal = true
		}
	}
	tenantID := strings.TrimSpace(p.Session.HumanTenantID)
	if a.cfg.Enterprise.StrictAirgap {
		return true, tenantID, p, hasPrincipal
	}
	if a.enterprise == nil || tenantID == "" {
		return false, tenantID, p, hasPrincipal
	}
	pol, err := a.enterprise.GetSecurityPolicy(c.Request.Context(), tenantID)
	if err != nil {
		return true, tenantID, p, hasPrincipal
	}
	if pol.AirgapZeroEgress ||
		slices.Contains(pol.LockedFields, "airgap_zero_egress") ||
		slices.Contains(pol.LockedFields, "network_mode") {
		return true, tenantID, p, hasPrincipal
	}
	if rawMode, ok := pol.CustomRules["network_mode"].(string); ok && strings.EqualFold(strings.TrimSpace(rawMode), "strict_airgap") {
		return true, tenantID, p, hasPrincipal
	}
	return false, tenantID, p, hasPrincipal
}
