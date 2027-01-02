package app

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
)

const maxDeviceAuditControlBodyBytes = 16 << 10

type deviceInactivityView struct {
	DeviceID            string `json:"device_id"`
	DeviceName          string `json:"device_name"`
	Connected           bool   `json:"connected"`
	Route               string `json:"route,omitempty"`
	RelayID             string `json:"relay_id,omitempty"`
	RelayLabel          string `json:"relay_label,omitempty"`
	LastActiveAt        string `json:"last_active_at"`
	InactiveDays        int    `json:"inactive_days"`
	Warning             bool   `json:"warning"`
	DaysUntilAutoRevoke int    `json:"days_until_auto_revoke"`
}

type deviceAuditSnapshotResponse struct {
	RetentionDays             int                              `json:"retention_days"`
	MaxEntries                int                              `json:"max_entries"`
	InactivityAutoRevokeDays  int                              `json:"inactivity_auto_revoke_days"`
	InactivityWarningLeadDays int                              `json:"inactivity_warning_lead_days"`
	Devices                   []deviceInactivityView           `json:"devices"`
	Entries                   []mobilegateway.DeviceAuditEntry `json:"entries"`
}

type deviceAuditSweepResponse struct {
	deviceAuditSnapshotResponse
	RevokedCount int `json:"revoked_count"`
}

type relayImpactControlRequest struct {
	ID     string `json:"id"`
	Action string `json:"action"`
}

func (a *App) initDeviceAuditLingerX() {
	if a == nil {
		return
	}
	if a.pairedPhones != nil && a.deviceInactivity == nil {
		a.deviceInactivity = pairedphone.NewInactivityMonitor(a.pairedPhones)
		a.deviceInactivity.SetAutoRevokeHook(a.onPairedPhoneAutoRevoked)
	}
	if a.mobileGateway != nil {
		if home := strings.TrimSpace(a.cfg.AirgapHome); home != "" {
			a.mobileGateway.ConfigureDeviceAudit(
				mobilegateway.NewDeviceAuditStore(filepath.Join(home, "mobile-device-audit-lingerx.jsonl"), nil),
			)
		}
		if a.deviceInactivity != nil {
			a.mobileGateway.AttachPhoneInactivityGuard(a.deviceInactivity.EnforceBeforeResume)
		}
	}
}

func (a *App) registerDeviceAuditControl(engine *gin.Engine) {
	engine.GET(mobilegateway.DeviceAuditControlPath, a.deviceAuditControl)
	engine.POST(mobilegateway.DeviceAuditSweepPath, a.deviceAuditSweep)
	engine.POST(mobilegateway.DeviceAuditRelayImpactPath, a.deviceAuditRelayImpact)
}

func (a *App) onPairedPhoneAutoRevoked(ev pairedphone.RevokedInactivePhone) {
	if a == nil {
		return
	}
	if a.mobileGateway != nil {
		a.mobileGateway.Disconnect(ev.PhoneID)
		a.mobileGateway.RecordDeviceAudit(mobilegateway.DeviceAuditEntry{
			OccurredAt:   ev.RevokedAt.UTC().Format(time.RFC3339),
			DeviceID:     ev.PhoneID,
			DeviceName:   ev.DeviceName,
			EventType:    mobilegateway.DeviceAuditEventRevokedInactive90d,
			Outcome:      mobilegateway.DeviceAuditOutcomeWarning,
			InactiveDays: ev.InactiveDays,
		})
	}
	a.notifyAccountSessionsRevoked(ev.AccountID)
}

func (a *App) activeDeviceSummaries(ctx context.Context) ([]pairedphone.ActivePhoneRecord, []mobilegateway.ActiveDeviceSummary) {
	if a.deviceInactivity == nil {
		return nil, nil
	}
	records, err := a.deviceInactivity.ListAllActiveApproved(ctx, "")
	if err != nil {
		if a.logger != nil {
			a.logger.Warn("mobile.device_audit_list_active_failed", "error", err)
		}
		return nil, nil
	}
	summaries := make([]mobilegateway.ActiveDeviceSummary, 0, len(records))
	for _, rec := range records {
		summaries = append(summaries, mobilegateway.ActiveDeviceSummary{
			DeviceID:   rec.ID,
			DeviceName: mobilegateway.SanitizeAuditLabel(rec.Name, "Paired Device"),
		})
	}
	return records, summaries
}

func (a *App) buildDeviceAuditSnapshot(ctx context.Context, now time.Time) deviceAuditSnapshotResponse {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	records, _ := a.activeDeviceSummaries(ctx)
	sessionByPhone := make(map[string]mobilegateway.ConnectedDeviceSession)
	if a.mobileGateway != nil {
		for _, sess := range a.mobileGateway.ConnectedSessions() {
			existing, ok := sessionByPhone[sess.PhoneID]
			if !ok || (existing.Route != "relay" && sess.Route == "relay") {
				sessionByPhone[sess.PhoneID] = sess
			}
		}
	}

	devices := make([]deviceInactivityView, 0, len(records))
	safeNameByDeviceID := make(map[string]string, len(records))
	for _, rec := range records {
		eval := pairedphone.EvaluateInactivity(rec.ID, rec.Name, rec.LastSeenAt, rec.PairedAt, now)
		if eval.Expired {
			continue
		}
		if safeName := mobilegateway.SanitizeAuditLabel(rec.Name, ""); safeName != "" {
			safeNameByDeviceID[rec.ID] = safeName
		}
		if a.mobileGateway != nil {
			a.mobileGateway.RememberAuditDeviceName(rec.ID, rec.Name)
		}
		sess, connected := sessionByPhone[rec.ID]
		lastActiveStr := ""
		if !eval.LastActiveAt.IsZero() {
			lastActiveStr = eval.LastActiveAt.UTC().Format(time.RFC3339)
		}
		devices = append(devices, deviceInactivityView{
			DeviceID:            rec.ID,
			DeviceName:          mobilegateway.SanitizeAuditLabel(rec.Name, "Paired Device"),
			Connected:           connected,
			Route:               sess.Route,
			RelayID:             sess.RelayID,
			RelayLabel:          mobilegateway.SanitizeAuditLabel(sess.RelayLabel, ""),
			LastActiveAt:        lastActiveStr,
			InactiveDays:        eval.InactiveDays,
			Warning:             eval.Warning,
			DaysUntilAutoRevoke: eval.DaysUntilAutoRevoke,
		})
	}

	entries := []mobilegateway.DeviceAuditEntry{}
	if a.mobileGateway != nil && a.mobileGateway.DeviceAudit() != nil {
		entries = a.mobileGateway.DeviceAudit().Entries()
		for i := range entries {
			entries[i].DeviceName = mobilegateway.SanitizeAuditLabel(entries[i].DeviceName, "")
			entries[i].RelayLabel = mobilegateway.SanitizeAuditLabel(entries[i].RelayLabel, "")
			if entries[i].DeviceName == "" && entries[i].DeviceID != "" &&
				(entries[i].EventType == mobilegateway.DeviceAuditEventConnected ||
					entries[i].EventType == mobilegateway.DeviceAuditEventDisconnected) {
				if knownName, ok := safeNameByDeviceID[entries[i].DeviceID]; ok {
					entries[i].DeviceName = knownName
				}
			}
		}
	}

	return deviceAuditSnapshotResponse{
		RetentionDays:             mobilegateway.DeviceAuditRetentionDays,
		MaxEntries:                mobilegateway.DeviceAuditMaxEntries,
		InactivityAutoRevokeDays:  pairedphone.InactivityAutoRevokeDays,
		InactivityWarningLeadDays: pairedphone.InactivityWarningLeadDays,
		Devices:                   devices,
		Entries:                   entries,
	}
}

func (a *App) deviceAuditControl(c *gin.Context) {
	if !a.authorizeRelayChainHostControl(c) {
		return
	}
	if a.deviceInactivity != nil {
		if _, err := a.deviceInactivity.SweepInactive(c.Request.Context()); err != nil && a.logger != nil {
			a.logger.Warn("mobile.device_audit_lazy_sweep_failed", "error", err)
		}
	}
	now := time.Now().UTC()
	if a.deviceInactivity != nil {
		now = a.deviceInactivity.Now()
	}
	c.JSON(http.StatusOK, a.buildDeviceAuditSnapshot(c.Request.Context(), now))
}

func (a *App) deviceAuditSweep(c *gin.Context) {
	if !a.authorizeRelayChainHostControl(c) {
		return
	}
	revokedCount := 0
	if a.deviceInactivity != nil {
		revoked, err := a.deviceInactivity.SweepInactive(c.Request.Context())
		if err != nil {
			a.writeError(c, http.StatusServiceUnavailable, "DEVICE_AUDIT_SWEEP_UNAVAILABLE", "Could not run paired-device inactivity check")
			return
		}
		revokedCount = len(revoked)
	}
	now := time.Now().UTC()
	if a.deviceInactivity != nil {
		now = a.deviceInactivity.Now()
	}
	c.JSON(http.StatusOK, deviceAuditSweepResponse{
		deviceAuditSnapshotResponse: a.buildDeviceAuditSnapshot(c.Request.Context(), now),
		RevokedCount:                revokedCount,
	})
}

func decodeRelayImpactRequest(r io.Reader) (relayImpactControlRequest, error) {
	var body relayImpactControlRequest
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil {
		return relayImpactControlRequest{}, mobilegateway.ErrRelayChainInvalid
	}
	if dec.Decode(new(any)) != io.EOF {
		return relayImpactControlRequest{}, mobilegateway.ErrRelayChainInvalid
	}
	return body, nil
}

func (a *App) deviceAuditRelayImpact(c *gin.Context) {
	if !a.authorizeRelayChainHostControl(c) {
		return
	}
	req, err := decodeRelayImpactRequest(http.MaxBytesReader(c.Writer, c.Request.Body, maxDeviceAuditControlBodyBytes))
	if err != nil {
		a.writeRelayChainError(c, err)
		return
	}
	if a.deviceInactivity != nil {
		_, _ = a.deviceInactivity.SweepInactive(c.Request.Context())
	}
	_, summaries := a.activeDeviceSummaries(c.Request.Context())
	preview, err := a.mobileGateway.PreviewRelayImpact(req.ID, req.Action, summaries)
	if err != nil {
		a.writeRelayChainError(c, err)
		return
	}
	c.JSON(http.StatusOK, preview)
}
