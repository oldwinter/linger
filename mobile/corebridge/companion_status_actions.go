package corebridge

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/companion"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/state"
)

// SettingsCompanionStatusDTO is returned by settings.companion.status.
// It is strictly read-only and carries zero secrets or tokens.
type SettingsCompanionStatusDTO struct {
	HasActiveHost     bool                            `json:"has_active_host"`
	HostID            string                          `json:"host_id,omitempty"`
	HostName          string                          `json:"host_name,omitempty"`
	HostMode          string                          `json:"host_mode,omitempty"`
	Phase             state.ConnectionPhase           `json:"phase"`
	Online            bool                            `json:"online"`
	PreferredRoute    string                          `json:"preferred_route"`
	RouteDiagnostics  relaytransport.RouteDiagnostics `json:"route_diagnostics"`
	Companion         *companion.ReadOnlySummary      `json:"companion,omitempty"`
	UnavailableReason string                          `json:"unavailable_reason,omitempty"`
	Demo              bool                            `json:"demo,omitempty"`
}

func demoRouteDiagnostics() relaytransport.RouteDiagnostics {
	now := time.Now().UTC().Truncate(time.Minute)
	return relaytransport.RouteDiagnostics{
		ActiveTier:        relaytransport.RouteLAN,
		ActiveEndpoint:    "https://192.168.1.42:48210",
		PreferredRoute:    config.RoutePreferenceAuto,
		SPKIPinned:        true,
		SPKIPinCount:      1,
		EndToEndEncrypted: true,
		RTTMs:             12,
		UpdatedAt:         now,
	}
}

func demoCompanionReadOnlySummary() companion.ReadOnlySummary {
	now := time.Now().UTC().Truncate(time.Minute)
	syncedAt := now.Add(-4 * time.Minute)
	expiresAt := now.AddDate(0, 6, 0)
	return companion.ReadOnlySummary{
		Available:             true,
		Mode:                  "official",
		EndpointURL:           "https://companion.lingerx.cloud",
		DeviceName:            "Studio Mac",
		Configured:            true,
		Authenticated:         true,
		VaultUnlocked:         true,
		SyncEnabled:           true,
		RelayEnabled:          true,
		Plan:                  "companion_pro",
		EntitlementState:      "active",
		LocalFeaturesFree:     true,
		Features:              []string{"sync", "relay", "snapshots", "garden"},
		Quotas:                companion.EntitlementQuotas{SyncStorageBytes: 10 * 1024 * 1024 * 1024, MaxDevices: 10, MaxGardens: 5, SnapshotRetentionDays: 90},
		ExpiresAt:             &expiresAt,
		LastSyncedAt:          &syncedAt,
		LastServerSeq:         42,
		LastHeadCommitID:      "commit_demo_42",
		CloudSnapshotCount:    14,
		TotalSnapshotCount:    18,
		LatestSnapshotAt:      &syncedAt,
		GardenCount:           1,
		HostRelayURL:          "wss://relay.lingerx.cloud",
		HostRelayHost:         "relay.lingerx.cloud",
		HostRelayConnected:    true,
		HostRelayKeyPinned:    true,
		HostRelaySPKIPinCount: 2,
		LANAddresses:          []string{"192.168.1.42"},
		TailscaleAddresses:    []string{"100.64.1.8"},
		FetchedAt:             now,
	}
}

func (r *Runtime) handleSettingsCompanionStatus(ctx context.Context) (SettingsCompanionStatusDTO, string, error) {
	if r.hasDemo() {
		summary := demoCompanionReadOnlySummary()
		return SettingsCompanionStatusDTO{
			HasActiveHost:    true,
			HostID:           demoHostID,
			HostName:         "Studio Mac",
			HostMode:         string(config.HostModeCompanion),
			Phase:            state.PhaseConnected,
			Online:           true,
			PreferredRoute:   config.RoutePreferenceAuto,
			RouteDiagnostics: demoRouteDiagnostics(),
			Companion:        &summary,
			Demo:             true,
		}, "", nil
	}

	snap := r.store.Snapshot()
	out := SettingsCompanionStatusDTO{
		Phase:            snap.Phase,
		Online:           snap.Online,
		PreferredRoute:   config.RoutePreferenceAuto,
		RouteDiagnostics: snap.RouteDiagnostics,
	}
	if snap.ActiveHost != nil {
		out.HasActiveHost = true
		out.HostID = snap.ActiveHost.ID
		out.HostName = snap.ActiveHost.Name
		out.HostMode = string(snap.ActiveHost.Mode)
		out.PreferredRoute = snap.ActiveHost.EffectivePreferredRoute()
		if out.RouteDiagnostics.PreferredRoute == "" {
			out.RouteDiagnostics.PreferredRoute = out.PreferredRoute
		}
		if out.RouteDiagnostics.ActiveTier == "" && snap.ActiveRouteTier != "" {
			out.RouteDiagnostics.ActiveTier = snap.ActiveRouteTier
		}
		if out.RouteDiagnostics.ActiveEndpoint == "" && snap.ActiveEndpoint != "" {
			out.RouteDiagnostics.ActiveEndpoint = snap.ActiveEndpoint
		}
		if out.RouteDiagnostics.RTTMs <= 0 && snap.RTTMs > 0 {
			out.RouteDiagnostics.RTTMs = int64(snap.RTTMs)
		}
	}

	session := r.store.SessionFor(ctx)
	if session.Client == nil {
		if snap.CompanionCloudStatus != nil && snap.WorkspaceGeneration == session.Generation {
			out.Companion = snap.CompanionCloudStatus
		}
		out.UnavailableReason = "NOT_CONNECTED"
		return out, "", nil
	}

	summary, err := r.store.FetchCompanionCloudStatus(ctx)
	if err != nil {
		if !errors.Is(err, context.Canceled) && snap.CompanionCloudStatus != nil && snap.WorkspaceGeneration == r.store.OutboxSession().Generation {
			out.Companion = snap.CompanionCloudStatus
		}
		out.UnavailableReason = classifyCompanionStatusUnavailable(err)
		return out, "", nil
	}

	out.Companion = &summary
	if refreshed := r.store.Snapshot(); refreshed.RouteDiagnostics.ActiveTier != "" {
		out.RouteDiagnostics = refreshed.RouteDiagnostics
	}
	r.coalescer.MarkDirty("settings", "diagnostics")
	return out, "", nil
}

func classifyCompanionStatusUnavailable(err error) string {
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		if apiErr.IsCode("COMPANION_UNAVAILABLE") || apiErr.StatusCode == http.StatusServiceUnavailable || apiErr.StatusCode == http.StatusNotFound {
			return "COMPANION_UNAVAILABLE"
		}
		if apiErr.IsUnauthenticated() {
			return "UNAUTHORIZED"
		}
		if strings.TrimSpace(apiErr.Code) != "" {
			return strings.TrimSpace(apiErr.Code)
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "TIMEOUT"
	}
	return "COMPANION_UNAVAILABLE"
}

func (r *Runtime) emitRouteChanged(ev relaytransport.RouteEvent) {
	r.coalescer.MarkDirty("core", "settings", "diagnostics")
	r.emitEvent(EventEnvelope{
		Type: "route.changed",
		Rev:  r.coalescer.Rev(),
		Data: ev,
	})
}

func (r *Runtime) handleTryLANUpgrade(ctx context.Context) (map[string]any, string, error) {
	if r.hasDemo() {
		return map[string]any{
			"upgraded":          false,
			"demo":              true,
			"route_diagnostics": demoRouteDiagnostics(),
		}, "", nil
	}
	upgraded := r.store.TryLANUpgrade(ctx)
	snap := r.store.Snapshot()
	r.coalescer.MarkDirty("core", "settings", "diagnostics")
	return map[string]any{
		"upgraded":          upgraded,
		"route_diagnostics": snap.RouteDiagnostics,
	}, "", nil
}

func optionalRouteDiagnostics(diag relaytransport.RouteDiagnostics) *relaytransport.RouteDiagnostics {
	if diag.ActiveTier == "" && diag.PreferredRoute == "" {
		return nil
	}
	cp := diag
	return &cp
}

func (r *Runtime) buildSettingsScope(snap state.Snapshot, demo *demoState) SettingsScopeDTO {
	hosts := snap.Hosts
	activeHost := snap.ActiveHost
	routeDiag := optionalRouteDiagnostics(snap.RouteDiagnostics)
	cloudStatus := snap.CompanionCloudStatus
	if demo != nil {
		hosts = demo.hosts()
		h := hosts[0]
		activeHost = &h
		d := demoRouteDiagnostics()
		routeDiag = &d
		cs := demoCompanionReadOnlySummary()
		cloudStatus = &cs
	}
	return SettingsScopeDTO{
		Prefs:                snap.Prefs,
		ActiveLocale:         i18n.ActiveLocale(),
		Hosts:                nonNilSlice(hosts),
		ActiveHost:           activeHost,
		CompanionStatus:      snap.CompanionStatus,
		CompanionCloudStatus: cloudStatus,
		CompanionHealth:      snap.CompanionHealth,
		CompanionDevices:     snap.CompanionDevices,
		RouteDiagnostics:     routeDiag,
		PushStatus:           snap.PushStatus,
		EdgeStatus:           snap.EdgeStatus,
		CacheStats:           snap.CacheStats,
		Update:               snap.Update,
		PendingHandoffs:      snap.PendingHandoffs,
		PendingQuickAsks:     snap.PendingQuickAsks,
		LiveHandoff:          snap.LiveHandoff,
	}
}

func (r *Runtime) buildDiagnosticsScope(snap state.Snapshot, demo *demoState) DiagnosticsScopeDTO {
	probes := make(map[string]HostProbeDTO, len(snap.HostProbes))
	for id, pr := range snap.HostProbes {
		probes[id] = toHostProbeDTO(pr)
	}
	diagPtr := optionalRouteDiagnostics(snap.RouteDiagnostics)
	if diagPtr == nil && demo != nil {
		d := demoRouteDiagnostics()
		diagPtr = &d
	}
	return DiagnosticsScopeDTO{
		Text:             r.store.DiagnosticsText(),
		StreamCursors:    snap.StreamCursors,
		HostProbes:       probes,
		CacheStats:       snap.CacheStats,
		Discovered:       toDiscoveredHostDTOs(snap.Discovered),
		RouteDiagnostics: diagPtr,
	}
}
