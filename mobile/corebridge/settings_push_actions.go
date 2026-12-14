package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
)

func (r *Runtime) handleSettingsPushGet() (any, string, error) {
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).getPushState(), "", nil
	}
	return r.buildSettingsPushStateDTO(), "", nil
}

func (r *Runtime) handlePushConfigure(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		HostID      string `json:"host_id,omitempty"`
		Enabled     bool   `json:"enabled"`
		Replies     *bool  `json:"replies,omitempty"`
		Decisions   *bool  `json:"decisions,omitempty"`
		WhenActive  bool   `json:"when_active"`
		ServiceURL  string `json:"service_url,omitempty"`
		ManualToken string `json:"manual_token,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if err := api.ValidatePushServiceURL(p.ServiceURL, false); err != nil {
		return nil, "INVALID_PAYLOAD", errors.New(pushbridge.PresentError(err))
	}
	replies := true
	if p.Replies != nil {
		replies = *p.Replies
	}
	decisions := true
	if p.Decisions != nil {
		decisions = *p.Decisions
	}
	serviceURL := strings.TrimRight(strings.TrimSpace(p.ServiceURL), "/")
	manualToken := strings.TrimSpace(p.ManualToken)

	if d := r.demoRef(); d != nil {
		res, code, err := settingsDepthDemoFor(d).configurePush(p.Enabled, replies, decisions, p.WhenActive, serviceURL, manualToken)
		if err != nil {
			return nil, code, err
		}
		r.coalescer.MarkDirty("core", "hosts", "settings")
		return res, "", nil
	}

	hostID := strings.TrimSpace(p.HostID)
	if hostID == "" {
		if ah := r.store.Snapshot().ActiveHost; ah != nil {
			hostID = ah.ID
		}
	}
	if hostID == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: connect to a host before configuring push notifications")
	}

	_, err := r.store.ConfigureHostPush(ctx, hostID, p.Enabled, replies, decisions, p.WhenActive, serviceURL, manualToken)
	r.coalescer.MarkDirty("core", "hosts", "settings")
	if err != nil {
		return nil, "", errors.New(pushbridge.PresentError(err))
	}
	return r.buildSettingsPushStateDTO(), "", nil
}
