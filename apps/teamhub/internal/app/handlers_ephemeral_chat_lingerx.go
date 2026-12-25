package app

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	nodeapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
)

type ephemeralPlacements interface {
	AnotherMePlacements(context.Context, store.ListAnotherMePlacementsParams) (teamhubinternal.AnotherMePlacementList, error)
}

func (a *App) ephemeralChat(c *gin.Context) {
	a.serveEphemeralChat(c, a.agents, airgap.Enabled)
}

// The only state read is the authenticated Human's active Computer placement.
// Never open a Room or pass a caller-supplied placement to the gateway.
func (a *App) serveEphemeralChat(c *gin.Context, placements ephemeralPlacements, offline func() bool) {
	c.Header("Cache-Control", "no-store")
	c.Header("X-Content-Type-Options", "nosniff")
	tenantID := c.Param("tenantId")
	owner, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return
	}
	unavailable := func() {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Temporary chat is unavailable on this Computer")
	}
	if owner == "" {
		unavailable()
		return
	}
	ctx := c.Request.Context()
	input := nodeapi.EphemeralChatInvocation{TenantId: tenantID, OwnerActorId: owner}
	blocked := func() {
		a.writeError(c, http.StatusForbidden, "AIRGAP_BLOCKED", "Air-Gapped Mode requires a local model")
	}
	if c.Request.Method == http.MethodPost {
		// A missing privacy boundary must not silently select cloud processing.
		var body struct {
			nodeapi.EphemeralChatRequest
			ExplicitLocalOnly *bool `json:"local_only"`
		}
		if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 256<<10), &body, "expected one chat request") != nil || body.ExplicitLocalOnly == nil || !validEphemeralChat(body.EphemeralChatRequest) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid temporary conversation")
			return
		}
		chat := body.EphemeralChatRequest
		chat.LocalOnly = *body.ExplicitLocalOnly
		if !chat.LocalOnly && (offline() || a.ephemeralChatEnterpriseCloudBlocked(ctx, tenantID)) {
			blocked()
			return
		}
		input.Chat = &chat
	}
	list, err := placements.AnotherMePlacements(ctx, store.ListAnotherMePlacementsParams{TenantID: tenantID, OwnerActorID: owner})
	if err != nil || len(list.Items) != 1 {
		unavailable()
		return
	}
	target := list.Items[0]
	if target.TenantId != tenantID || target.OwnerActorId != owner || target.Status != "active" || target.ComputerId == "" || target.AgentId == "" {
		unavailable()
		return
	}
	input.AgentId, input.ComputerId = target.AgentId, target.ComputerId
	client := netaddr.NewHTTPClient(netaddr.ClientOptions{Policy: netaddr.PolicyAllowPrivate, Timeout: 3 * time.Minute})
	defer client.CloseIdleConnections()
	gateway, err := roomagent.NewAgentManagementClient(a.cfg.NodeServicesURL, a.cfg.NodeServicesInternalToken, client)
	if err != nil {
		unavailable()
		return
	}
	response, err := gateway.InvokeEphemeralChat(ctx, input)
	if err != nil {
		unavailable()
		return
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusForbidden {
		blocked()
		return
	}
	if response.StatusCode == http.StatusBadRequest {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid temporary conversation")
		return
	}
	if response.StatusCode != http.StatusOK {
		unavailable()
		return
	}
	if input.Chat == nil {
		c.DataFromReader(http.StatusOK, -1, "application/json", response.Body, nil)
		return
	}
	c.Header("Content-Type", "application/x-ndjson")
	c.Header("X-Accel-Buffering", "no")
	// Flush as bytes arrive. A missing terminal record is an interrupted turn.
	buf := make([]byte, 16<<10)
	for {
		n, err := response.Body.Read(buf)
		if n > 0 {
			if _, writeErr := c.Writer.Write(buf[:n]); writeErr != nil {
				return
			}
			c.Writer.Flush()
		}
		if err != nil {
			return
		}
	}
}

func (a *App) ephemeralChatEnterpriseCloudBlocked(ctx context.Context, tenantID string) bool {
	if !a.cfg.Enterprise.Mode {
		return false
	}
	if a.cfg.Enterprise.StrictAirgap || a.enterprise == nil {
		return true
	}
	pol, err := a.enterprise.GetSecurityPolicy(ctx, tenantID)
	if err != nil {
		return true
	}
	if pol.AirgapZeroEgress || pol.BlockPublicCloudModels ||
		slices.Contains(pol.LockedFields, "airgap_zero_egress") ||
		slices.Contains(pol.LockedFields, "block_public_cloud_models") ||
		slices.Contains(pol.LockedFields, "network_mode") {
		return true
	}
	if rawMode, ok := pol.CustomRules["network_mode"].(string); ok && strings.EqualFold(strings.TrimSpace(rawMode), "strict_airgap") {
		return true
	}
	return false
}

func validEphemeralChat(chat nodeapi.EphemeralChatRequest) bool {
	if chat.Model == "" || len(chat.Model) > 512 || len(chat.Messages) > 63 || len(chat.Messages)%2 == 0 {
		return false
	}
	for i, m := range chat.Messages {
		if strings.TrimSpace(m.Content) == "" || len(m.Content) > 65536 || (i%2 == 0 && m.Role != "user") || (i%2 == 1 && m.Role != "assistant") {
			return false
		}
	}
	return true
}
