package app

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const maxRelayChainControlBodyBytes = 64 << 10

type relayChainControlMutation struct {
	Action         string                             `json:"action"`
	ID             string                             `json:"id,omitempty"`
	Label          string                             `json:"label,omitempty"`
	URL            string                             `json:"url,omitempty"`
	Enabled        *bool                              `json:"enabled,omitempty"`
	CertPinSHA256  string                             `json:"cert_pin_sha256,omitempty"`
	ClearPin       bool                               `json:"clear_pin,omitempty"`
	AuthToken      *string                            `json:"auth_token,omitempty"`
	ClearAuthToken bool                               `json:"clear_auth_token,omitempty"`
	IDs            []string                           `json:"ids,omitempty"`
	Policy         mobilegateway.RelaySelectionPolicy `json:"policy,omitempty"`
	Secrets        map[string]string                  `json:"secrets,omitempty"`
}

func (a *App) registerRelayChainControl(engine *gin.Engine) {
	engine.GET(mobilegateway.RelayChainControlPath, a.relayChainControl)
	engine.PUT(mobilegateway.RelayChainControlPath, a.relayChainControl)
	engine.POST(mobilegateway.RelayChainProbePath, a.relayChainProbe)
	a.registerDeviceAuditControl(engine)
}

func (a *App) authorizeRelayChainHostControl(c *gin.Context) bool {
	r := c.Request
	c.Header("Cache-Control", "no-store")
	phoneID, phone := mobilegateway.PhoneID(r.Context())
	_, noise := mobilegateway.ConnectionID(r.Context())
	if phone || noise || isPhoneOrRemoteVirtualNetCaller(r) {
		a.activity.ledger.RecordRelayChain("", networkactivity.RelayChainActivity{
			RelayID: phoneID,
			Action:  "endpoint_updated",
		}, "blocked", "RELAY_PRIVATE_FROM_PHONE")
		a.writeError(c, http.StatusForbidden, "RELAY_PRIVATE_FROM_PHONE", "Only the host computer can manage relay chain settings")
		return false
	}
	token, ok := strictAgentBearer(c)
	if len(r.Header.Values("Origin")) != 0 || !ok || a.cfg.TeamHubInternalToken == "" ||
		subtle.ConstantTimeCompare([]byte(token), []byte(a.cfg.TeamHubInternalToken)) != 1 {
		a.writeError(c, http.StatusForbidden, "HOST_CONTROL_REQUIRED", "Desktop control credentials are required")
		return false
	}
	return a.mobileRelaysReady(c)
}

func (a *App) writeRelayChainError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, mobilegateway.ErrRelayLimitExceeded):
		a.writeError(c, http.StatusConflict, "relay_limit_exceeded", "At most 8 self-hosted relays can be stored")
	case errors.Is(err, mobilegateway.ErrEnabledRelayLimitExceeded):
		a.writeError(c, http.StatusConflict, "enabled_relay_limit_exceeded", "At most 5 self-hosted relays can be enabled at once")
	case errors.Is(err, mobilegateway.ErrRelayDuplicate):
		a.writeError(c, http.StatusConflict, "relay_duplicate", "This relay address is already in the chain")
	case errors.Is(err, mobilegateway.ErrRelayNotFound):
		a.writeError(c, http.StatusNotFound, "relay_not_found", "Relay entry not found")
	case errors.Is(err, mobilegateway.ErrRelayPinInvalid):
		a.writeError(c, http.StatusBadRequest, "relay_pin_invalid", "Certificate SHA-256 fingerprint format is invalid")
	case errors.Is(err, mobilegateway.ErrRelayPinRequired):
		a.writeError(c, http.StatusBadRequest, "relay_pin_required", "A SHA-256 certificate fingerprint pin is required for bare-IP relays")
	case errors.Is(err, mobilegateway.ErrRelayChainInvalid):
		a.writeError(c, http.StatusBadRequest, "invalid_relay_chain", "Relay chain request is invalid")
	default:
		a.writeError(c, http.StatusServiceUnavailable, "relay_chain_storage_unavailable", "Could not persist relay chain settings")
	}
}

func decodeRelayChainMutation(r io.Reader) (relayChainControlMutation, error) {
	var body relayChainControlMutation
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		return relayChainControlMutation{}, mobilegateway.ErrRelayChainInvalid
	}
	if dec.Decode(new(any)) != io.EOF {
		return relayChainControlMutation{}, mobilegateway.ErrRelayChainInvalid
	}
	return body, nil
}

func (a *App) relayChainControl(c *gin.Context) {
	if !a.authorizeRelayChainHostControl(c) {
		return
	}
	if c.Request.Method == http.MethodGet {
		c.JSON(http.StatusOK, a.mobileGateway.RelayChain())
		return
	}

	req, err := decodeRelayChainMutation(http.MaxBytesReader(c.Writer, c.Request.Body, maxRelayChainControlBodyBytes))
	if err != nil {
		a.writeRelayChainError(c, err)
		return
	}

	var (
		status     mobilegateway.RelayChainStatus
		auditLabel string
		auditEvent mobilegateway.DeviceAuditEventType
	)
	switch req.Action {
	case "add":
		enabled := true
		if req.Enabled != nil {
			enabled = *req.Enabled
		}
		token := ""
		if req.AuthToken != nil {
			token = *req.AuthToken
		}
		status, err = a.mobileGateway.AddRelayChainEntry(mobilegateway.RelayChainEntry{
			ID:            req.ID,
			Label:         req.Label,
			URL:           req.URL,
			Enabled:       enabled,
			CertPinSHA256: req.CertPinSHA256,
		}, token)
	case "remove":
		auditLabel = a.mobileGateway.RelayLabelByID(req.ID)
		status, err = a.mobileGateway.RemoveRelayChainEntry(req.ID)
		if err == nil {
			auditEvent = mobilegateway.DeviceAuditEventRelayRemoved
		}
	case "set_enabled":
		if req.Enabled == nil {
			err = mobilegateway.ErrRelayChainInvalid
		} else {
			auditLabel = a.mobileGateway.RelayLabelByID(req.ID)
			status, err = a.mobileGateway.SetRelayChainEntryEnabled(req.ID, *req.Enabled)
			if err == nil && !*req.Enabled {
				auditEvent = mobilegateway.DeviceAuditEventRelayDisabled
			}
		}
	case "reorder":
		status, err = a.mobileGateway.ReorderRelayChain(req.IDs)
	case "set_policy":
		status, err = a.mobileGateway.SetRelayChainPolicy(req.Policy)
	case "update_endpoint":
		status, err = a.mobileGateway.UpdateRelayEndpointInPlace(
			req.ID,
			req.URL,
			req.CertPinSHA256,
			req.ClearPin,
			req.AuthToken,
			req.ClearAuthToken,
		)
	case "rehydrate_secrets":
		if req.Secrets == nil {
			err = mobilegateway.ErrRelayChainInvalid
		} else {
			status, err = a.mobileGateway.HydrateRelayChainSecrets(req.Secrets)
		}
	default:
		err = mobilegateway.ErrRelayChainInvalid
	}
	if err != nil {
		a.writeRelayChainError(c, err)
		return
	}
	if auditEvent != "" {
		a.mobileGateway.RecordDeviceAudit(mobilegateway.DeviceAuditEntry{
			EventType:  auditEvent,
			Outcome:    mobilegateway.DeviceAuditOutcomeOK,
			RelayLabel: auditLabel,
		})
	}
	a.syncMobileRelays(c.Request.Context())
	c.JSON(http.StatusOK, status)
}

func (a *App) relayChainProbe(c *gin.Context) {
	if !a.authorizeRelayChainHostControl(c) {
		return
	}
	status := a.mobileGateway.ProbeRelayChain(c.Request.Context())
	a.syncMobileRelays(c.Request.Context())
	c.JSON(http.StatusOK, status)
}
