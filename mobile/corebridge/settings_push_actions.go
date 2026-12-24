package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
)

const maxLiveActivityIDRunes = 128

// SettingsLiveActivityGrantResultDTO is returned by push.syncLiveActivityGrant
// and push.clearLiveActivityGrant. Raw push tokens and sealed grants are never echoed.
type SettingsLiveActivityGrantResultDTO struct {
	Synced                  bool                 `json:"synced,omitempty"`
	Cleared                 bool                 `json:"cleared,omitempty"`
	TokenKind               string               `json:"token_kind,omitempty"`
	ActivityID              string               `json:"activity_id,omitempty"`
	TokenPreview            string               `json:"token_preview,omitempty"`
	ExpiresAt               string               `json:"expires_at,omitempty"`
	LiveActivityGrantActive bool                 `json:"live_activity_grant_active"`
	State                   SettingsPushStateDTO `json:"state"`
	Demo                    bool                 `json:"demo,omitempty"`
}

func (r *Runtime) handleSettingsPushGet(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).getPushState(), "", nil
	}
	session := r.store.SessionFor(ctx)
	if ctx.Err() != nil {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	dto := r.buildSettingsPushStateDTO()
	if r.store.SessionFor(ctx).Generation != session.Generation {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	return dto, "", nil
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

	if r.store.IsBiometricLocked() {
		return nil, "BIOMETRIC_LOCKED", errors.New("corebridge: push configuration blocked while app is biometric locked")
	}

	session := r.store.SessionFor(ctx)
	if ctx.Err() != nil {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	hostID := strings.TrimSpace(p.HostID)
	snap := r.store.Snapshot()
	if hostID == "" {
		if ah := snap.ActiveHost; ah != nil {
			hostID = ah.ID
		}
	} else if session.Generation != 0 && snap.ActiveHost != nil && snap.ActiveHost.ID != hostID {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	if hostID == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: connect to a host before configuring push notifications")
	}

	_, err := r.store.ConfigureHostPush(ctx, hostID, p.Enabled, replies, decisions, p.WhenActive, serviceURL, manualToken)
	if errors.Is(err, context.Canceled) || r.store.SessionFor(ctx).Generation != session.Generation {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	r.coalescer.MarkDirty("core", "hosts", "settings")
	if err != nil {
		return nil, "", errors.New(pushbridge.PresentError(err))
	}
	dto := r.buildSettingsPushStateDTO()
	if r.store.SessionFor(ctx).Generation != session.Generation {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	return dto, "", nil
}

func isValidLiveActivityTokenKindArg(tokenKind string) bool {
	return tokenKind == api.LiveActivityTokenKindPushToStart || tokenKind == api.LiveActivityTokenKindActivityUpdate
}

func (r *Runtime) handlePushSyncLiveActivityGrant(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		TokenKind      string `json:"token_kind"`
		Token          string `json:"token"`
		ActivityID     string `json:"activity_id,omitempty"`
		HandoffEnabled *bool  `json:"handoff_enabled,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	tokenKind := strings.TrimSpace(p.TokenKind)
	if !isValidLiveActivityTokenKindArg(tokenKind) {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: token_kind must be %q or %q", api.LiveActivityTokenKindPushToStart, api.LiveActivityTokenKindActivityUpdate)
	}

	rawToken := strings.TrimSpace(p.Token)
	parsed, ok := pushbridge.ParseToken(rawToken)
	if !ok || (parsed.Kind != pushbridge.TokenKindAPNsLiveActivity && parsed.Kind != pushbridge.TokenKindFCM) {
		return nil, "INVALID_PAYLOAD", pushbridge.ErrInvalidToken
	}

	activityID := strings.TrimSpace(p.ActivityID)
	if len(activityID) > maxLiveActivityIDRunes || strings.ContainsAny(activityID, "\r\n\x00") {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: activity_id must be at most 128 characters without control characters")
	}

	if d := r.demoRef(); d != nil {
		res, code, err := settingsDepthDemoFor(d).syncLiveActivityGrant(tokenKind, parsed.Canonical, activityID, p.HandoffEnabled)
		if err != nil {
			return nil, code, err
		}
		r.coalescer.MarkDirty("core", "hosts", "settings")
		return res, "", nil
	}

	if r.store.IsBiometricLocked() {
		return nil, "BIOMETRIC_LOCKED", errors.New("corebridge: Live Activity grant sync blocked while app is biometric locked")
	}

	session := r.store.SessionFor(ctx)
	if ctx.Err() != nil {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	if session.Client == nil || session.Scope == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: connect to a host before syncing Live Activity grants")
	}

	grantResp, err := r.store.SyncLiveActivityGrant(ctx, tokenKind, parsed.Canonical, activityID, p.HandoffEnabled)
	if errors.Is(err, context.Canceled) || r.store.SessionFor(ctx).Generation != session.Generation {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	r.coalescer.MarkDirty("core", "hosts", "settings")
	if err != nil {
		code := ""
		if errors.Is(err, pushbridge.ErrInvalidToken) {
			code = "INVALID_PAYLOAD"
		}
		return nil, code, errors.New(pushbridge.PresentError(err))
	}

	stateDTO := r.buildSettingsPushStateDTO()
	if r.store.SessionFor(ctx).Generation != session.Generation {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	return SettingsLiveActivityGrantResultDTO{
		Synced:                  true,
		TokenKind:               tokenKind,
		ActivityID:              activityID,
		TokenPreview:            pushbridge.MaskToken(parsed.Canonical),
		ExpiresAt:               strings.TrimSpace(grantResp.ExpiresAt),
		LiveActivityGrantActive: stateDTO.Status.LiveActivityGrantActive,
		State:                   stateDTO,
	}, "", nil
}

func (r *Runtime) handlePushClearLiveActivityGrant(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		TokenKind string `json:"token_kind,omitempty"`
	}
	if len(strings.TrimSpace(string(payload))) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}

	tokenKind := strings.TrimSpace(p.TokenKind)
	if tokenKind != "" && !isValidLiveActivityTokenKindArg(tokenKind) {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: token_kind must be empty, %q, or %q", api.LiveActivityTokenKindPushToStart, api.LiveActivityTokenKindActivityUpdate)
	}

	if d := r.demoRef(); d != nil {
		res := settingsDepthDemoFor(d).clearLiveActivityGrant(tokenKind)
		r.coalescer.MarkDirty("core", "hosts", "settings")
		return res, "", nil
	}

	if r.store.IsBiometricLocked() {
		return nil, "BIOMETRIC_LOCKED", errors.New("corebridge: Live Activity grant clear blocked while app is biometric locked")
	}

	session := r.store.SessionFor(ctx)
	if ctx.Err() != nil {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	if session.Client == nil || session.Scope == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: connect to a host before clearing Live Activity grants")
	}

	if err := r.store.ClearLiveActivityGrant(ctx, tokenKind); err != nil {
		if errors.Is(err, context.Canceled) || r.store.SessionFor(ctx).Generation != session.Generation {
			return nil, "WORKSPACE_CHANGED", context.Canceled
		}
		return nil, "", errors.New(pushbridge.PresentError(err))
	}
	if r.store.SessionFor(ctx).Generation != session.Generation {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	r.coalescer.MarkDirty("core", "hosts", "settings")

	stateDTO := r.buildSettingsPushStateDTO()
	if r.store.SessionFor(ctx).Generation != session.Generation {
		return nil, "WORKSPACE_CHANGED", context.Canceled
	}
	return SettingsLiveActivityGrantResultDTO{
		Cleared:                 true,
		TokenKind:               tokenKind,
		LiveActivityGrantActive: stateDTO.Status.LiveActivityGrantActive,
		State:                   stateDTO,
	}, "", nil
}
