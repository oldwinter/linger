package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// LocalAiPolicyState represents the Daemon's active Privacy Airlock policy.
type LocalAiPolicyState struct {
	Mode                   string   `json:"mode"`
	BlockCategories        []string `json:"block_categories"`
	MaxHighRiskBeforeBlock int      `json:"max_high_risk_before_block"`
	LocalClassifierEnabled bool     `json:"local_classifier_enabled"`
}

// LocalAiGlossaryEntry defines one user-protected term masked before cloud escalation.
type LocalAiGlossaryEntry struct {
	Term          string `json:"term"`
	Category      string `json:"category"`
	CaseSensitive bool   `json:"case_sensitive,omitempty"`
	WholeWord     bool   `json:"whole_word,omitempty"`
}

// LocalAiPendingDecision describes a paused outbound cloud request awaiting operator approval.
type LocalAiPendingDecision struct {
	DecisionID   string         `json:"decision_id"`
	SessionID    string         `json:"session_id"`
	Endpoint     string         `json:"endpoint"`
	Reason       string         `json:"reason"`
	EntityCounts map[string]int `json:"entity_counts"`
	Choices      []string       `json:"choices"`
	CreatedAt    string         `json:"created_at"`
}

// LocalAiSessionAudit reports aggregate Privacy Airlock statistics without raw sensitive text.
type LocalAiSessionAudit struct {
	SessionID          string         `json:"session_id"`
	TotalRequests      int            `json:"total_requests"`
	PseudonymizedCount int            `json:"pseudonymized_count"`
	BlockedCount       int            `json:"blocked_count"`
	AllowedCount       int            `json:"allowed_count"`
	TotalMasked        int            `json:"total_masked"`
	TotalRehydrated    int            `json:"total_rehydrated"`
	EntityCounts       map[string]int `json:"entity_counts"`
	LastActivity       string         `json:"last_activity"`
}

const maxLocalAiDecisionsLog = 1024

// LocalAiController owns live volatile Privacy Airlock state and Compute Mesh
// runtime controls inside the Local Computer Daemon.
type LocalAiController struct {
	mu             sync.RWMutex
	computerID     string
	meshRouter     *computemesh.MeshRouter
	gameMode       *computemesh.GameModeYieldController
	vault          *privacy.Vault
	policy         LocalAiPolicyState
	glossary       []LocalAiGlossaryEntry
	audit          LocalAiSessionAudit
	pending        map[string]LocalAiPendingDecision
	decisionsLog   map[string]string
	decisionsOrder []string
	localMedia     *LocalMediaService
	now            func() time.Time
}

// NewLocalAiController initializes a LocalAiController with volatile in-memory
// Privacy Airlock storage and Compute Mesh routing/game-mode controllers.
func NewLocalAiController(computerID string) *LocalAiController {
	nowFn := time.Now
	ctrl := &LocalAiController{
		computerID: computerID,
		meshRouter: computemesh.NewMeshRouter(computemesh.RouterConfig{
			Now: nowFn,
		}),
		gameMode: computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
			Enabled: true,
			Now:     nowFn,
		}),
		vault: privacy.NewVault(privacy.VaultConfig{
			Clock: nowFn,
		}),
		policy: LocalAiPolicyState{
			Mode:                   "standard",
			BlockCategories:        []string{"PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"},
			MaxHighRiskBeforeBlock: 0,
			LocalClassifierEnabled: true,
		},
		glossary: []LocalAiGlossaryEntry{},
		audit: LocalAiSessionAudit{
			SessionID:    "default",
			EntityCounts: map[string]int{},
			LastActivity: nowFn().UTC().Format(time.RFC3339),
		},
		pending:      map[string]LocalAiPendingDecision{},
		decisionsLog: map[string]string{},
		now:          nowFn,
	}
	return ctrl
}

// Vault exposes the volatile in-memory pseudonymization vault for BYOK proxy wiring.
func (c *LocalAiController) Vault() *privacy.Vault {
	return c.vault
}

// MeshRouter exposes the multi-host Compute Mesh router.
func (c *LocalAiController) MeshRouter() *computemesh.MeshRouter {
	return c.meshRouter
}

// GameModeController exposes the GPU Game-Mode Auto-Yield controller.
func (c *LocalAiController) GameModeController() *computemesh.GameModeYieldController {
	return c.gameMode
}

// SetLocalMedia attaches the Daemon's LocalMediaService so lightweight status
// and preset queries can be answered over local_ai_control without carrying
// large image bytes inside the 4 MiB WebSocket frame.
func (c *LocalAiController) SetLocalMedia(svc *LocalMediaService) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.localMedia = svc
}

// Execute runs one validated local_ai_control action and returns its JSON payload.
func (c *LocalAiController) Execute(action string, rawPayload json.RawMessage) (map[string]any, error) {
	switch action {
	case "mesh_status":
		return c.meshStatus(), nil
	case "set_game_mode":
		var req struct {
			Enabled bool `json:"enabled"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid set_game_mode payload")
			}
		}
		return c.setGameMode(req.Enabled), nil
	case "airlock_status":
		return c.airlockStatus(), nil
	case "update_policy":
		var patch struct {
			Mode                   *string  `json:"mode"`
			BlockCategories        []string `json:"block_categories"`
			MaxHighRiskBeforeBlock *int     `json:"max_high_risk_before_block"`
			LocalClassifierEnabled *bool    `json:"local_classifier_enabled"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &patch); err != nil {
				return nil, errors.New("invalid update_policy payload")
			}
		}
		return c.updatePolicy(patch.Mode, patch.BlockCategories, patch.MaxHighRiskBeforeBlock, patch.LocalClassifierEnabled), nil
	case "update_glossary":
		var req struct {
			Entries []LocalAiGlossaryEntry `json:"entries"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid update_glossary payload")
			}
		}
		return c.updateGlossary(req.Entries), nil
	case "purge_vault":
		var req struct {
			SessionID string `json:"session_id"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid purge_vault payload")
			}
		}
		return c.purgeVault(req.SessionID), nil
	case "submit_decision":
		var req struct {
			DecisionID string `json:"decision_id"`
			Choice     string `json:"choice"`
		}
		if err := json.Unmarshal(rawPayload, &req); err != nil || strings.TrimSpace(req.DecisionID) == "" {
			return nil, errors.New("invalid submit_decision payload")
		}
		return c.submitDecision(req.DecisionID, req.Choice), nil
	case "local_media_status", "local_media_models":
		c.mu.RLock()
		svc := c.localMedia
		c.mu.RUnlock()
		return svc.StatusPayload(), nil
	default:
		return nil, errors.New("unsupported local_ai_control action")
	}
}

func (c *LocalAiController) meshStatus() map[string]any {
	c.mu.RLock()
	defer c.mu.RUnlock()

	rawPeers := c.meshRouter.SnapshotPeers()
	peers := make([]map[string]any, 0, len(rawPeers))
	failoverTarget := ""
	for _, peer := range rawPeers {
		healthy := peer.Online && peer.CircuitState == computemesh.CircuitClosed
		freeGB := float64(peer.FreeMemoryBytes) / float64(1<<30)
		totalGB := float64(peer.TotalMemoryBytes) / float64(1<<30)
		models := peer.LoadedModels
		if models == nil {
			models = []string{}
		}
		peers = append(peers, map[string]any{
			"id":                peer.PeerID,
			"display_name":      peer.DisplayName,
			"endpoint_url":      peer.EndpointURL,
			"transport":         string(peer.DiscoverySource),
			"healthy":           healthy,
			"latency_ms":        peer.RTTMs,
			"free_vram_gb":      freeGB,
			"total_vram_gb":     totalGB,
			"active_slots":      peer.Telemetry.Inference.ActiveSlots,
			"max_slots":         peer.Telemetry.Inference.TotalSlots,
			"queue_depth":       peer.ActiveQueueDepth,
			"thermal_throttled": !peer.ThermallyHealthy,
			"loaded_models":     models,
			"is_local":          peer.IsLocal,
		})
		if failoverTarget == "" && !peer.IsLocal && healthy {
			failoverTarget = peer.PeerID
		}
	}
	gm := c.gameModeStatusLocked()
	return map[string]any{
		"computer_id":        c.computerID,
		"peers":              peers,
		"game_mode":          gm,
		"failover_target_id": failoverTarget,
		"is_local_fallback":  len(peers) <= 1,
		"supported":          true,
		"online":             true,
	}
}

func (c *LocalAiController) setGameMode(enabled bool) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gameMode.SetEnabled(enabled)
	return c.gameModeStatusLocked()
}

func (c *LocalAiController) gameModeStatusLocked() map[string]any {
	status := c.gameMode.Status()
	return map[string]any{
		"enabled":              status.Enabled,
		"state":                string(status.State),
		"active_action":        string(status.ActiveAction),
		"trigger_process":      status.TriggerProcess,
		"rerouted_peer_id":     status.TargetPeerID,
		"cooldown_remaining_s": status.CooldownRemainingS,
	}
}

func (c *LocalAiController) airlockStatus() map[string]any {
	c.mu.RLock()
	defer c.mu.RUnlock()
	policyCopy := c.policy
	if c.policy.BlockCategories != nil {
		policyCopy.BlockCategories = append([]string(nil), c.policy.BlockCategories...)
	}
	glossaryCopy := append([]LocalAiGlossaryEntry{}, c.glossary...)
	auditCopy := c.audit
	auditCopy.EntityCounts = maps.Clone(c.audit.EntityCounts)
	if auditCopy.EntityCounts == nil {
		auditCopy.EntityCounts = map[string]int{}
	}
	decisions := make([]LocalAiPendingDecision, 0, len(c.pending))
	for _, d := range c.pending {
		dCopy := d
		if d.EntityCounts != nil {
			dCopy.EntityCounts = maps.Clone(d.EntityCounts)
		}
		if d.Choices != nil {
			dCopy.Choices = append([]string(nil), d.Choices...)
		}
		decisions = append(decisions, dCopy)
	}
	sort.Slice(decisions, func(i, j int) bool {
		return decisions[i].DecisionID < decisions[j].DecisionID
	})
	return map[string]any{
		"policy":            policyCopy,
		"glossary":          glossaryCopy,
		"session_audit":     auditCopy,
		"pending_decisions": decisions,
	}
}

func (c *LocalAiController) updatePolicy(mode *string, blockCats []string, maxHigh *int, localClassifier *bool) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	if mode != nil && strings.TrimSpace(*mode) != "" {
		c.policy.Mode = strings.TrimSpace(*mode)
	}
	if blockCats != nil {
		c.policy.BlockCategories = append([]string(nil), blockCats...)
	}
	if maxHigh != nil && *maxHigh >= 0 {
		c.policy.MaxHighRiskBeforeBlock = *maxHigh
	}
	if localClassifier != nil {
		c.policy.LocalClassifierEnabled = *localClassifier
	}
	return map[string]any{
		"mode":                       c.policy.Mode,
		"block_categories":           append([]string(nil), c.policy.BlockCategories...),
		"max_high_risk_before_block": c.policy.MaxHighRiskBeforeBlock,
		"local_classifier_enabled":   c.policy.LocalClassifierEnabled,
	}
}

func (c *LocalAiController) updateGlossary(entries []LocalAiGlossaryEntry) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	if entries == nil {
		c.glossary = []LocalAiGlossaryEntry{}
	} else {
		c.glossary = append([]LocalAiGlossaryEntry(nil), entries...)
	}
	return map[string]any{
		"entries": append([]LocalAiGlossaryEntry{}, c.glossary...),
	}
}

func (c *LocalAiController) purgeVault(sessionID string) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	trimmed := strings.TrimSpace(sessionID)
	if trimmed == "" || trimmed == "all" {
		c.vault.PurgeAll()
	} else {
		c.vault.Purge(trimmed)
	}
	c.audit.TotalMasked = 0
	c.audit.TotalRehydrated = 0
	c.audit.EntityCounts = map[string]int{}
	c.audit.LastActivity = c.now().UTC().Format(time.RFC3339)
	return map[string]any{
		"purged":     true,
		"session_id": trimmed,
	}
}

func (c *LocalAiController) submitDecision(decisionID, choice string) map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.pending, decisionID)
	if _, exists := c.decisionsLog[decisionID]; !exists {
		if len(c.decisionsLog) >= maxLocalAiDecisionsLog && len(c.decisionsOrder) > 0 {
			oldest := c.decisionsOrder[0]
			c.decisionsOrder[0] = ""
			c.decisionsOrder = c.decisionsOrder[1:]
			delete(c.decisionsLog, oldest)
		}
		c.decisionsOrder = append(c.decisionsOrder, decisionID)
	}
	c.decisionsLog[decisionID] = choice
	c.audit.LastActivity = c.now().UTC().Format(time.RFC3339)
	return map[string]any{
		"decision_id": decisionID,
		"choice":      choice,
		"resolved":    true,
	}
}

func (d *Daemon) handleLocalAiControlCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalAiControl
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local_ai_control command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local_ai_control command expiry")
	}
	sendFailed := func(code, message string, retryable bool) error {
		frame := wire.CapabilityLocalAiControlFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLocalAiControl,
			Action:          request.Action,
			Outcome:         wire.OutcomeFailed,
			Error: wire.AgentRunnerError{
				Code:      code,
				Message:   message,
				Retryable: retryable,
			},
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilityLocalAiControlFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		})
	}

	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("LOCAL_AI_CONTROL_FORBIDDEN", "This Computer does not belong to the owner.", false)
	case !expiresAt.After(time.Now()):
		return sendFailed("LOCAL_AI_CONTROL_EXPIRED", "The local AI control request expired; try again.", true)
	case d.localAiControl == nil:
		return sendFailed("LOCAL_AI_CONTROL_UNSUPPORTED", "Local AI control is not enabled on this Computer.", false)
	}

	result, err := d.localAiControl.Execute(request.Action, request.Payload)
	if err != nil {
		slog.Warn("local_ai_control.execute_failed", "action", request.Action, "error", err)
		return sendFailed("LOCAL_AI_CONTROL_INVALID", err.Error(), false)
	}
	resultRaw, err := json.Marshal(result)
	if err != nil {
		return sendFailed("LOCAL_AI_CONTROL_FAILED", "Failed to encode local AI control result.", true)
	}

	frame := wire.CapabilityLocalAiControlSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalAiControl,
		Action:          request.Action,
		Outcome:         wire.OutcomeSucceeded,
		Result:          resultRaw,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityLocalAiControlSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}
