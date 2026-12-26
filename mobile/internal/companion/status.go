// Package companion provides read-only models and TeamHub fetch helpers for
// LingerX Companion sync, cloud snapshots, Relay posture, and offline Ed25519
// entitlement summaries consumed by the native mobile clients.
package companion

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// EntitlementQuotas mirrors TeamHub's CompanionEntitlementQuotas schema.
type EntitlementQuotas struct {
	SyncStorageBytes      int64 `json:"sync_storage_bytes"`
	MaxDevices            int   `json:"max_devices"`
	MaxGardens            int   `json:"max_gardens"`
	SnapshotRetentionDays int   `json:"snapshot_retention_days"`
}

// Entitlement mirrors TeamHub's CompanionEntitlementResponse schema.
type Entitlement struct {
	State             string            `json:"state"`
	Plan              string            `json:"plan"`
	Features          []string          `json:"features"`
	Quotas            EntitlementQuotas `json:"quotas"`
	ExpiresAt         *time.Time        `json:"expires_at,omitempty"`
	GraceUntil        *time.Time        `json:"grace_until,omitempty"`
	KeyID             string            `json:"key_id,omitempty"`
	LocalFeaturesFree bool              `json:"local_features_free"`
}

// RelayStatus mirrors TeamHub's CompanionRelayStatusResponse schema.
type RelayStatus struct {
	Enabled               bool     `json:"enabled"`
	AirGapped             bool     `json:"air_gapped"`
	RelayURL              string   `json:"relay_url"`
	StaticPublicKey       string   `json:"static_public_key"`
	SPKIPins              []string `json:"spki_pins"`
	Connected             bool     `json:"connected"`
	LANAddresses          []string `json:"lan_addresses"`
	TailscaleAddresses    []string `json:"tailscale_addresses"`
	VPNAddresses          []string `json:"vpn_addresses,omitempty"`
	ManualVirtualNetHosts []string `json:"manual_virtual_net_hosts,omitempty"`
}

// GardenDeployment captures the read-only summary fields of a hosted Garden.
type GardenDeployment struct {
	Slug        string    `json:"slug"`
	Title       string    `json:"title"`
	PublicURL   string    `json:"public_url"`
	PageCount   int       `json:"page_count"`
	Status      string    `json:"status"`
	PublishedAt time.Time `json:"published_at"`
	UpdatedAt   time.Time `json:"updated_at"`
}

// StatusResponse mirrors GET /v0/tenants/:tenantId/companion/status.
type StatusResponse struct {
	Mode              string             `json:"mode"`
	EndpointURL       string             `json:"endpoint_url"`
	VaultID           string             `json:"vault_id"`
	DeviceID          string             `json:"device_id"`
	DeviceName        string             `json:"device_name"`
	Configured        bool               `json:"configured"`
	Authenticated     bool               `json:"authenticated"`
	VaultUnlocked     bool               `json:"vault_unlocked"`
	SyncEnabled       bool               `json:"sync_enabled"`
	RelayEnabled      bool               `json:"relay_enabled"`
	AirGapped         bool               `json:"air_gapped"`
	AirGappedByEnv    bool               `json:"air_gapped_by_env"`
	LastHeadCommitID  string             `json:"last_head_commit_id"`
	LastServerSeq     int64              `json:"last_server_seq"`
	LastSyncedAt      *time.Time         `json:"last_synced_at,omitempty"`
	LastSyncError     string             `json:"last_sync_error"`
	OpenConflictCount int                `json:"open_conflict_count"`
	Entitlement       Entitlement        `json:"entitlement"`
	Relay             RelayStatus        `json:"relay"`
	Gardens           []GardenDeployment `json:"gardens"`
}

// SnapshotSummary mirrors one item in GET /v0/tenants/:tenantId/companion/snapshots.
type SnapshotSummary struct {
	ID         string    `json:"id"`
	Source     string    `json:"source"`
	Kind       string    `json:"kind"`
	CommitID   string    `json:"commit_id"`
	ServerSeq  int64     `json:"server_seq"`
	DeviceID   string    `json:"device_id"`
	FileCount  int       `json:"file_count"`
	TotalBytes int64     `json:"total_bytes"`
	Summary    string    `json:"summary"`
	CreatedAt  time.Time `json:"created_at"`
}

// SnapshotListResponse mirrors GET /v0/tenants/:tenantId/companion/snapshots.
type SnapshotListResponse struct {
	Items []SnapshotSummary `json:"items"`
}

// ReadOnlySummary is the mobile-facing read-only Companion sync, cloud
// snapshot, host relay, and entitlement projection. It contains no secrets.
type ReadOnlySummary struct {
	Available             bool              `json:"available"`
	Mode                  string            `json:"mode"`
	EndpointURL           string            `json:"endpoint_url,omitempty"`
	DeviceName            string            `json:"device_name,omitempty"`
	Configured            bool              `json:"configured"`
	Authenticated         bool              `json:"authenticated"`
	VaultUnlocked         bool              `json:"vault_unlocked"`
	SyncEnabled           bool              `json:"sync_enabled"`
	RelayEnabled          bool              `json:"relay_enabled"`
	AirGapped             bool              `json:"air_gapped"`
	AirGappedByEnv        bool              `json:"air_gapped_by_env"`
	Plan                  string            `json:"plan"`
	EntitlementState      string            `json:"entitlement_state"`
	LocalFeaturesFree     bool              `json:"local_features_free"`
	Features              []string          `json:"features"`
	Quotas                EntitlementQuotas `json:"quotas"`
	ExpiresAt             *time.Time        `json:"expires_at,omitempty"`
	GraceUntil            *time.Time        `json:"grace_until,omitempty"`
	LastSyncedAt          *time.Time        `json:"last_synced_at,omitempty"`
	LastServerSeq         int64             `json:"last_server_seq"`
	LastHeadCommitID      string            `json:"last_head_commit_id,omitempty"`
	LastSyncError         string            `json:"last_sync_error,omitempty"`
	OpenConflictCount     int               `json:"open_conflict_count"`
	CloudSnapshotCount    int               `json:"cloud_snapshot_count"`
	TotalSnapshotCount    int               `json:"total_snapshot_count"`
	LatestSnapshotAt      *time.Time        `json:"latest_snapshot_at,omitempty"`
	GardenCount           int               `json:"garden_count"`
	HostRelayURL          string            `json:"host_relay_url,omitempty"`
	HostRelayHost         string            `json:"host_relay_host,omitempty"`
	HostRelayConnected    bool              `json:"host_relay_connected"`
	HostRelayKeyPinned    bool              `json:"host_relay_key_pinned"`
	HostRelaySPKIPinCount int               `json:"host_relay_spki_pin_count"`
	LANAddresses          []string          `json:"lan_addresses"`
	TailscaleAddresses    []string          `json:"tailscale_addresses"`
	VPNAddresses          []string          `json:"vpn_addresses"`
	ManualVirtualNetHosts []string          `json:"manual_virtual_net_hosts"`
	FetchedAt             time.Time         `json:"fetched_at"`
}

// JSONRequester matches api.Client.DoJSON so this package stays decoupled from
// internal/api and avoids import cycles.
type JSONRequester func(ctx context.Context, method, path string, reqBody, respBody any) error

// FetchReadOnlySummary reads GET /v0/tenants/:tenantId/companion/status and
// performs a best-effort read of GET /v0/tenants/:tenantId/companion/snapshots
// to populate CloudSnapshotCount without failing the summary if snapshots are
// disabled or unavailable.
func FetchReadOnlySummary(ctx context.Context, doJSON JSONRequester, tenantID string) (ReadOnlySummary, error) {
	if doJSON == nil {
		return ReadOnlySummary{}, errors.New("companion: JSON requester is nil")
	}
	trimmedTenant := strings.TrimSpace(tenantID)
	if trimmedTenant == "" {
		return ReadOnlySummary{}, errors.New("companion: tenant ID is required")
	}
	escapedTenant := url.PathEscape(trimmedTenant)
	statusPath := fmt.Sprintf("/v0/tenants/%s/companion/status", escapedTenant)

	var rawStatus StatusResponse
	if err := doJSON(ctx, http.MethodGet, statusPath, nil, &rawStatus); err != nil {
		return ReadOnlySummary{}, err
	}

	var snapshots []SnapshotSummary
	if !rawStatus.AirGapped {
		var snapResp SnapshotListResponse
		snapPath := fmt.Sprintf("/v0/tenants/%s/companion/snapshots", escapedTenant)
		if err := doJSON(ctx, http.MethodGet, snapPath, nil, &snapResp); err == nil {
			snapshots = snapResp.Items
		}
	}

	return BuildReadOnlySummary(rawStatus, snapshots, time.Now().UTC()), nil
}

// BuildReadOnlySummary projects raw TeamHub Companion responses into a clean,
// deterministic ReadOnlySummary with non-nil slices.
func BuildReadOnlySummary(status StatusResponse, snapshots []SnapshotSummary, now time.Time) ReadOnlySummary {
	cloudSnapshots := 0
	var latestSnap *time.Time
	for _, snap := range snapshots {
		src := strings.ToLower(strings.TrimSpace(snap.Source))
		if src == "" || src == "cloud" {
			cloudSnapshots++
		}
		if !snap.CreatedAt.IsZero() && (latestSnap == nil || snap.CreatedAt.After(*latestSnap)) {
			ts := snap.CreatedAt.UTC()
			latestSnap = &ts
		}
	}

	publishedGardens := 0
	for _, g := range status.Gardens {
		if strings.EqualFold(strings.TrimSpace(g.Status), "published") {
			publishedGardens++
		}
	}

	features := make([]string, len(status.Entitlement.Features))
	copy(features, status.Entitlement.Features)
	lanAddrs := make([]string, len(status.Relay.LANAddresses))
	copy(lanAddrs, status.Relay.LANAddresses)
	tsAddrs := make([]string, len(status.Relay.TailscaleAddresses))
	copy(tsAddrs, status.Relay.TailscaleAddresses)
	vpnAddrs := make([]string, len(status.Relay.VPNAddresses))
	copy(vpnAddrs, status.Relay.VPNAddresses)
	manualVirtualNetHosts := make([]string, len(status.Relay.ManualVirtualNetHosts))
	copy(manualVirtualNetHosts, status.Relay.ManualVirtualNetHosts)

	mode := strings.TrimSpace(status.Mode)
	if mode == "" {
		mode = "local_only"
	}
	plan := strings.TrimSpace(status.Entitlement.Plan)
	if plan == "" {
		plan = "free"
	}
	entState := strings.TrimSpace(status.Entitlement.State)
	if entState == "" {
		entState = "free"
	}

	relayURL := strings.TrimRight(strings.TrimSpace(status.Relay.RelayURL), "/")
	return ReadOnlySummary{
		Available:             true,
		Mode:                  mode,
		EndpointURL:           strings.TrimRight(strings.TrimSpace(status.EndpointURL), "/"),
		DeviceName:            strings.TrimSpace(status.DeviceName),
		Configured:            status.Configured,
		Authenticated:         status.Authenticated,
		VaultUnlocked:         status.VaultUnlocked,
		SyncEnabled:           status.SyncEnabled,
		RelayEnabled:          status.RelayEnabled,
		AirGapped:             status.AirGapped,
		AirGappedByEnv:        status.AirGappedByEnv,
		Plan:                  plan,
		EntitlementState:      entState,
		LocalFeaturesFree:     status.Entitlement.LocalFeaturesFree,
		Features:              features,
		Quotas:                status.Entitlement.Quotas,
		ExpiresAt:             copyTimePtr(status.Entitlement.ExpiresAt),
		GraceUntil:            copyTimePtr(status.Entitlement.GraceUntil),
		LastSyncedAt:          copyTimePtr(status.LastSyncedAt),
		LastServerSeq:         status.LastServerSeq,
		LastHeadCommitID:      strings.TrimSpace(status.LastHeadCommitID),
		LastSyncError:         strings.TrimSpace(status.LastSyncError),
		OpenConflictCount:     status.OpenConflictCount,
		CloudSnapshotCount:    cloudSnapshots,
		TotalSnapshotCount:    len(snapshots),
		LatestSnapshotAt:      latestSnap,
		GardenCount:           publishedGardens,
		HostRelayURL:          relayURL,
		HostRelayHost:         extractHost(relayURL),
		HostRelayConnected:    status.Relay.Connected,
		HostRelayKeyPinned:    strings.TrimSpace(status.Relay.StaticPublicKey) != "",
		HostRelaySPKIPinCount: len(status.Relay.SPKIPins),
		LANAddresses:          lanAddrs,
		TailscaleAddresses:    tsAddrs,
		VPNAddresses:          vpnAddrs,
		ManualVirtualNetHosts: manualVirtualNetHosts,
		FetchedAt:             now.UTC(),
	}
}

func copyTimePtr(t *time.Time) *time.Time {
	if t == nil || t.IsZero() {
		return nil
	}
	cp := t.UTC()
	return &cp
}

func extractHost(raw string) string {
	if raw == "" {
		return ""
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return ""
	}
	return strings.ToLower(parsed.Host)
}
