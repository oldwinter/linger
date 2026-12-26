package app

import (
	"errors"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilerelay"
)

// The Relay node list is deployment-wide, like the web search keys: any
// signed-in Human may change it. A node only forwards end-to-end encrypted
// bytes, and the Gateway dials it only on the fixed Relay paths.

func (a *App) mobileRelaysReady(c *gin.Context) bool {
	if a.mobileGateway == nil {
		a.writeError(c, http.StatusServiceUnavailable, "MOBILE_UNAVAILABLE", "Phones cannot connect: this deployment has no secret seed")
		return false
	}
	return true
}

func (a *App) relayNodeView(node mobilerelay.Node, masterEnabled bool) httpapi.MobileRelayNode {
	return httpapi.MobileRelayNode{
		Id: node.ID, Url: node.URL, Label: node.Label, Kind: httpapi.MobileRelayNodeKind(node.Kind),
		Enabled: node.Enabled, Connected: masterEnabled && node.Enabled && a.mobileGateway.RelayConnected(node.URL),
	}
}

func (a *App) writeMobileRelayNodeList(c *gin.Context, masterEnabled bool, nodes []mobilerelay.Node) {
	items := make([]httpapi.MobileRelayNode, 0, len(nodes))
	for _, node := range nodes {
		items = append(items, a.relayNodeView(node, masterEnabled))
	}
	includeManualHosts := !isPhoneOrRemoteVirtualNetCaller(c.Request)
	var buckets mobilegateway.DirectAddressBuckets
	if includeManualHosts {
		buckets = a.mobileGateway.DirectAddressBuckets()
	} else {
		buckets = a.mobileGateway.AutoDirectAddressBuckets()
	}
	lanAddresses := buckets.LAN
	tailscaleAddresses := buckets.Tailscale
	vpnAddresses := buckets.VPN
	resp := httpapi.MobileRelayNodeList{
		Enabled:            &masterEnabled,
		Items:              items,
		LinksOff:           a.mobileRelayLinksOff,
		LanAddresses:       &lanAddresses,
		TailscaleAddresses: &tailscaleAddresses,
		VpnAddresses:       &vpnAddresses,
	}
	if includeManualHosts {
		manualVirtualNetHosts := a.mobileGateway.ManualVirtualNetHosts()
		resp.ManualVirtualNetHosts = &manualVirtualNetHosts
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

func (a *App) listMobileRelayNodes(c *gin.Context) {
	if !a.mobileRelaysReady(c) {
		return
	}
	masterEnabled, err := a.mobileRelays.Enabled(c.Request.Context())
	if err != nil {
		a.internalError(c, "read relay settings", err)
		return
	}
	nodes, err := a.mobileRelays.List(c.Request.Context())
	if err != nil {
		a.internalError(c, "list relay nodes", err)
		return
	}
	a.writeMobileRelayNodeList(c, masterEnabled, nodes)
}

func isPhoneOrRemoteVirtualNetCaller(r *http.Request) bool {
	if r == nil {
		return false
	}
	if _, fromPhone := mobilegateway.PhoneSession(r.Context()); fromPhone {
		return true
	}
	for name := range r.Header {
		if strings.HasPrefix(strings.ToLower(name), "x-linger-companion-") {
			return true
		}
	}
	if len(r.Header.Values("X-Linger-Mesh-Forwarded")) > 0 ||
		len(r.Header.Values("X-Linger-Remote-Forwarded")) > 0 {
		return true
	}
	return !localDisplay(r)
}

func (a *App) updateMobileRelays(c *gin.Context) {
	if !a.mobileRelaysReady(c) {
		return
	}
	var request httpapi.UpdateMobileRelaysRequest
	if decodeJSON(c, &request) != nil || (request.Enabled == nil && request.ManualVirtualNetHosts == nil) {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Relay update is invalid")
		return
	}
	var validatedManualHosts []string
	if request.ManualVirtualNetHosts != nil {
		if isPhoneOrRemoteVirtualNetCaller(c.Request) {
			a.writeError(c, http.StatusForbidden, "RELAY_PRIVATE_FROM_PHONE", "Manual virtual LAN addresses can be changed only on the computer")
			return
		}
		var err error
		validatedManualHosts, err = mobilegateway.ValidateManualVirtualNetHosts(*request.ManualVirtualNetHosts)
		if errors.Is(err, mobilegateway.ErrTooManyManualVirtualNetHosts) {
			a.writeError(c, http.StatusBadRequest, "TOO_MANY_VIRTUAL_NET_HOSTS", "At most 8 manual virtual LAN addresses are allowed")
			return
		}
		if errors.Is(err, mobilegateway.ErrInvalidManualVirtualNetHost) {
			a.writeError(c, http.StatusBadRequest, "INVALID_VIRTUAL_NET_HOST", "Manual virtual LAN addresses must be plain IPv4 addresses or hostnames without ports, paths, credentials, or wildcards")
			return
		}
		if err != nil {
			a.internalError(c, "validate manual virtual LAN hosts", err)
			return
		}
	}
	var (
		masterEnabled bool
		prevEnabled   bool
		toggled       bool
		err           error
	)
	if request.Enabled != nil {
		prevEnabled, err = a.mobileRelays.Enabled(c.Request.Context())
		if err != nil {
			a.internalError(c, "read relay settings", err)
			return
		}
		masterEnabled, err = a.mobileRelays.SetAllEnabled(c.Request.Context(), *request.Enabled)
		if err != nil {
			a.internalError(c, "update relays", err)
			return
		}
		toggled = true
	} else {
		masterEnabled, err = a.mobileRelays.Enabled(c.Request.Context())
		if err != nil {
			a.internalError(c, "read relay settings", err)
			return
		}
	}
	if request.ManualVirtualNetHosts != nil {
		if _, err := a.mobileGateway.SetManualVirtualNetHosts(validatedManualHosts); err != nil {
			if toggled && prevEnabled != masterEnabled {
				_, _ = a.mobileRelays.SetAllEnabled(c.Request.Context(), prevEnabled)
			}
			a.internalError(c, "save manual virtual LAN hosts", err)
			return
		}
	}
	if toggled {
		a.syncMobileRelays(c.Request.Context())
	}
	nodes, err := a.mobileRelays.List(c.Request.Context())
	if err != nil {
		a.internalError(c, "list relay nodes", err)
		return
	}
	a.writeMobileRelayNodeList(c, masterEnabled, nodes)
}

func (a *App) createMobileRelayNode(c *gin.Context) {
	if !a.mobileRelaysReady(c) {
		return
	}
	var request httpapi.CreateMobileRelayNodeRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Relay node request is invalid")
		return
	}
	label := ""
	if request.Label != nil {
		label = *request.Label
	}
	origin, err := mobilerelay.NewNodeURL(request.Url)
	_, fromPhone := mobilegateway.PhoneSession(c.Request.Context())
	if err == nil && fromPhone {
		err = mobilerelay.CheckPublic(c.Request.Context(), origin)
	}
	var node mobilerelay.Node
	if err == nil {
		node, err = a.mobileRelays.Create(c.Request.Context(), origin, label, fromPhone)
	}
	switch {
	case errors.Is(err, mobilerelay.ErrPrivate):
		a.writeError(c, http.StatusForbidden, "RELAY_PRIVATE_FROM_PHONE", "A node on a private network can be added only on the computer")
		return
	case errors.Is(err, mobilerelay.ErrRetired):
		a.writeError(c, http.StatusBadRequest, "INVALID_RELAY_URL", "This built-in Relay address is retired. Use your own Relay origin.")
		return
	case errors.Is(err, mobilerelay.ErrInvalidURL):
		a.writeError(c, http.StatusBadRequest, "INVALID_RELAY_URL", "A Relay node URL is a ws:// or wss:// origin with no path")
		return
	case errors.Is(err, mobilerelay.ErrExists):
		a.writeError(c, http.StatusConflict, "RELAY_EXISTS", "This Relay node is already listed")
		return
	case errors.Is(err, mobilerelay.ErrTooMany):
		a.writeError(c, http.StatusConflict, "TOO_MANY_RELAYS", "Remove a custom Relay node before adding another")
		return
	case err != nil:
		a.internalError(c, "create relay node", err)
		return
	}
	a.syncMobileRelays(c.Request.Context())
	masterEnabled, err := a.mobileRelays.Enabled(c.Request.Context())
	if err != nil {
		a.internalError(c, "read relay settings", err)
		return
	}
	c.JSON(http.StatusCreated, a.relayNodeView(node, masterEnabled))
}

func (a *App) updateMobileRelayNode(c *gin.Context) {
	if !a.mobileRelaysReady(c) {
		return
	}
	var request httpapi.UpdateMobileRelayNodeRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Relay node update is invalid")
		return
	}
	node, err := a.mobileRelays.SetEnabled(c.Request.Context(), c.Param("relayId"), request.Enabled)
	if errors.Is(err, mobilerelay.ErrNotFound) {
		a.writeError(c, http.StatusNotFound, "RELAY_NOT_FOUND", "No Relay node has this ID")
		return
	}
	if err != nil {
		a.internalError(c, "update relay node", err)
		return
	}
	a.syncMobileRelays(c.Request.Context())
	masterEnabled, err := a.mobileRelays.Enabled(c.Request.Context())
	if err != nil {
		a.internalError(c, "read relay settings", err)
		return
	}
	c.JSON(http.StatusOK, a.relayNodeView(node, masterEnabled))
}

func (a *App) removeMobileRelayNode(c *gin.Context) {
	if !a.mobileRelaysReady(c) {
		return
	}
	err := a.mobileRelays.Remove(c.Request.Context(), c.Param("relayId"))
	if errors.Is(err, mobilerelay.ErrOfficial) {
		a.writeError(c, http.StatusConflict, "RELAY_OFFICIAL", "Official Relay nodes can be turned off but not removed")
		return
	}
	if err != nil {
		a.internalError(c, "remove relay node", err)
		return
	}
	a.syncMobileRelays(c.Request.Context())
	c.Status(http.StatusNoContent)
}
