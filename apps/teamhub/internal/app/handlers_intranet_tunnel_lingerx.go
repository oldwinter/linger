// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

package app

import (
	"context"
	"crypto/subtle"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// Re-read the live device session and pairing for each stream. Neither a
// room role nor a human browser session proves ownership of this machine.
func (a *App) intranetTunnelOwner(ctx context.Context, phone mobilegateway.Phone) string {
	if phone.Pending || phone.ID == "" || len(phone.SessionDigest) == 0 || a.pairedPhones == nil || a.sessions == nil {
		return ""
	}
	session, err := a.activeStreamSession(ctx, phone.SessionDigest)
	if err != nil || session.ID == "" || session.AccountID == "" {
		return ""
	}
	if a.cfg.Enterprise.Mode {
		if a.enterprise == nil {
			return ""
		}
		if _, err := a.enterprise.ResolvePrincipalMembership(ctx, session.HumanTenantID, session.AccountID); err != nil {
			return ""
		}
	}
	owner, err := a.resolveDeploymentHostOwnerAccountID(ctx)
	if err != nil || owner != session.AccountID {
		return ""
	}
	id, err := a.pairedPhones.PhoneForSession(ctx, session.ID)
	if err != nil || id != phone.ID {
		return ""
	}
	return owner
}

// The private Desktop bridge is not a browser or Agent API operation.
func (a *App) registerIntranetTunnelControl(engine *gin.Engine) {
	engine.GET(mobilegateway.TunnelControlPath, a.intranetTunnelControl)
	engine.PUT(mobilegateway.TunnelControlPath, a.intranetTunnelControl)
	a.registerRelayChainControl(engine)
}

func (a *App) intranetTunnelControl(c *gin.Context) {
	r := c.Request
	c.Header("Cache-Control", "no-store")
	phoneID, phone := mobilegateway.PhoneID(r.Context())
	_, noise := mobilegateway.ConnectionID(r.Context())
	if phone || noise || isPhoneOrRemoteVirtualNetCaller(r) {
		a.activity.ledger.RecordTunnel("", networkactivity.TunnelActivity{DeviceID: phoneID}, "blocked", "RELAY_PRIVATE_FROM_PHONE", 0, 0)
		a.writeError(c, http.StatusForbidden, "RELAY_PRIVATE_FROM_PHONE", "Only the host computer can manage this setting")
		return
	}
	token, ok := strictAgentBearer(c)
	if len(r.Header.Values("Origin")) != 0 || !ok || a.cfg.TeamHubInternalToken == "" ||
		subtle.ConstantTimeCompare([]byte(token), []byte(a.cfg.TeamHubInternalToken)) != 1 {
		a.writeError(c, http.StatusForbidden, "HOST_CONTROL_REQUIRED", "Desktop control credentials are required")
		return
	}
	if !a.mobileRelaysReady(c) {
		return
	}
	if r.Method == http.MethodPut {
		policy, err := mobilegateway.DecodeTunnelConfig(http.MaxBytesReader(c.Writer, r.Body, 16<<10))
		if err != nil {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "A complete tunnel policy is required")
			return
		}
		err = a.mobileGateway.SetIntranetTunnel(policy)
		if errors.Is(err, mobilegateway.ErrTunnelBlockedPort) {
			a.writeError(c, http.StatusBadRequest, "BLOCKED_TUNNEL_PORT", "This port cannot be allowed")
			return
		}
		if errors.Is(err, mobilegateway.ErrTunnelConfig) {
			a.writeError(c, http.StatusBadRequest, "INVALID_TUNNEL_TARGET", "Use a private web address on another device")
			return
		}
		if err != nil {
			a.writeError(c, http.StatusServiceUnavailable, "TUNNEL_STORAGE_UNAVAILABLE", "Could not save the local policy")
			return
		}
	}
	c.JSON(http.StatusOK, a.mobileGateway.IntranetTunnel())
}
