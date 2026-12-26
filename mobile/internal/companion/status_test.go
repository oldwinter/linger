package companion

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"
)

func TestFetchReadOnlySummarySuccessWithSnapshots(t *testing.T) {
	syncedAt := time.Date(2026, 12, 13, 12, 30, 0, 0, time.UTC)
	expiresAt := time.Date(2027, 6, 1, 0, 0, 0, 0, time.UTC)
	snapTime1 := time.Date(2026, 12, 12, 8, 0, 0, 0, time.UTC)
	snapTime2 := time.Date(2026, 12, 13, 12, 29, 0, 0, time.UTC)

	var seenPaths []string
	doJSON := func(_ context.Context, method, path string, _ any, respBody any) error {
		if method != http.MethodGet {
			t.Fatalf("method = %q, want GET", method)
		}
		seenPaths = append(seenPaths, path)
		switch path {
		case "/v0/tenants/ten_123/companion/status":
			payload := StatusResponse{
				Mode:              "official",
				EndpointURL:       "https://companion.lingerx.cloud/",
				DeviceName:        "Studio Mac",
				Configured:        true,
				Authenticated:     true,
				VaultUnlocked:     true,
				SyncEnabled:       true,
				RelayEnabled:      true,
				LastHeadCommitID:  "commit_abc",
				LastServerSeq:     42,
				LastSyncedAt:      &syncedAt,
				OpenConflictCount: 1,
				Entitlement: Entitlement{
					State:             "active",
					Plan:              "companion_pro",
					Features:          []string{"sync", "relay", "snapshots"},
					LocalFeaturesFree: true,
					ExpiresAt:         &expiresAt,
					Quotas: EntitlementQuotas{
						SyncStorageBytes:      10 * 1024 * 1024 * 1024,
						MaxDevices:            10,
						MaxGardens:            5,
						SnapshotRetentionDays: 90,
					},
				},
				Relay: RelayStatus{
					Enabled:            true,
					RelayURL:           "wss://relay.lingerx.cloud/",
					StaticPublicKey:    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
					SPKIPins:           []string{"pin1", "pin2"},
					Connected:          true,
					LANAddresses:       []string{"192.168.1.42"},
					TailscaleAddresses: []string{"100.64.0.8"},
				},
				Gardens: []GardenDeployment{
					{Slug: "notes", Status: "published"},
					{Slug: "draft", Status: "unpublished"},
				},
			}
			raw, _ := json.Marshal(payload)
			return json.Unmarshal(raw, respBody)
		case "/v0/tenants/ten_123/companion/snapshots":
			payload := SnapshotListResponse{
				Items: []SnapshotSummary{
					{ID: "s1", Source: "cloud", Kind: "sync", CreatedAt: snapTime1},
					{ID: "s2", Source: "local", Kind: "manual", CreatedAt: snapTime1},
					{ID: "s3", Source: "cloud", Kind: "sync", CreatedAt: snapTime2},
				},
			}
			raw, _ := json.Marshal(payload)
			return json.Unmarshal(raw, respBody)
		default:
			t.Fatalf("unexpected path %q", path)
			return nil
		}
	}

	got, err := FetchReadOnlySummary(context.Background(), doJSON, "ten_123")
	if err != nil {
		t.Fatalf("FetchReadOnlySummary: %v", err)
	}
	if len(seenPaths) != 2 {
		t.Fatalf("seenPaths = %v, want 2 requests", seenPaths)
	}
	if !got.Available || got.Mode != "official" || got.Plan != "companion_pro" || got.EntitlementState != "active" {
		t.Fatalf("unexpected summary header: %+v", got)
	}
	if !got.LocalFeaturesFree || got.OpenConflictCount != 1 || got.LastServerSeq != 42 {
		t.Fatalf("unexpected sync metadata: %+v", got)
	}
	if got.LastSyncedAt == nil || !got.LastSyncedAt.Equal(syncedAt) {
		t.Fatalf("LastSyncedAt = %v, want %v", got.LastSyncedAt, syncedAt)
	}
	if got.CloudSnapshotCount != 2 || got.TotalSnapshotCount != 3 {
		t.Fatalf("snapshot counts = cloud:%d total:%d, want 2/3", got.CloudSnapshotCount, got.TotalSnapshotCount)
	}
	if got.LatestSnapshotAt == nil || !got.LatestSnapshotAt.Equal(snapTime2) {
		t.Fatalf("LatestSnapshotAt = %v, want %v", got.LatestSnapshotAt, snapTime2)
	}
	if got.GardenCount != 1 {
		t.Fatalf("GardenCount = %d, want 1 published garden", got.GardenCount)
	}
	if got.HostRelayHost != "relay.lingerx.cloud" || !got.HostRelayConnected || !got.HostRelayKeyPinned || got.HostRelaySPKIPinCount != 2 {
		t.Fatalf("unexpected relay summary: %+v", got)
	}
}

func TestFetchReadOnlySummarySnapshotFailureIsBestEffort(t *testing.T) {
	doJSON := func(_ context.Context, _, path string, _ any, respBody any) error {
		switch path {
		case "/v0/tenants/ten_1/companion/status":
			raw, _ := json.Marshal(StatusResponse{
				Mode:        "self_hosted",
				Configured:  true,
				Entitlement: Entitlement{State: "self_hosted", Plan: "self_hosted", LocalFeaturesFree: true},
			})
			return json.Unmarshal(raw, respBody)
		case "/v0/tenants/ten_1/companion/snapshots":
			return errors.New("snapshots forbidden")
		default:
			return errors.New("unexpected path")
		}
	}

	got, err := FetchReadOnlySummary(context.Background(), doJSON, "ten_1")
	if err != nil {
		t.Fatalf("expected best-effort snapshots failure not to fail status: %v", err)
	}
	if !got.Available || got.Plan != "self_hosted" || got.CloudSnapshotCount != 0 {
		t.Fatalf("unexpected summary: %+v", got)
	}
}

func TestFetchReadOnlySummaryAirGappedSkipsSnapshots(t *testing.T) {
	calls := 0
	doJSON := func(_ context.Context, _, path string, _ any, respBody any) error {
		calls++
		if path != "/v0/tenants/ten_air/companion/status" {
			t.Fatalf("air-gapped summary must not call %q", path)
		}
		raw, _ := json.Marshal(StatusResponse{
			Mode:        "local_only",
			AirGapped:   true,
			Entitlement: Entitlement{State: "free", Plan: "free", LocalFeaturesFree: true},
		})
		return json.Unmarshal(raw, respBody)
	}

	got, err := FetchReadOnlySummary(context.Background(), doJSON, "ten_air")
	if err != nil {
		t.Fatalf("FetchReadOnlySummary: %v", err)
	}
	if calls != 1 || !got.AirGapped || got.Mode != "local_only" {
		t.Fatalf("calls=%d summary=%+v", calls, got)
	}
	if got.VPNAddresses == nil || len(got.VPNAddresses) != 0 {
		t.Fatalf("expected non-nil empty VPNAddresses when omitted by older servers, got %#v", got.VPNAddresses)
	}
}

func TestBuildReadOnlySummaryCarriesVPNAndManualVirtualNetHosts(t *testing.T) {
	status := StatusResponse{
		Mode: "local_only",
		Relay: RelayStatus{
			LANAddresses:          []string{"192.168.1.42"},
			TailscaleAddresses:    []string{"100.88.1.2"},
			VPNAddresses:          []string{"10.126.126.2", "10.200.0.2"},
			ManualVirtualNetHosts: []string{"easytier.home.arpa"},
		},
	}
	summary := BuildReadOnlySummary(status, nil, time.Date(2026, 12, 26, 3, 0, 0, 0, time.UTC))
	if len(summary.VPNAddresses) != 2 || summary.VPNAddresses[0] != "10.126.126.2" || summary.VPNAddresses[1] != "10.200.0.2" {
		t.Fatalf("VPNAddresses = %v", summary.VPNAddresses)
	}
	if len(summary.ManualVirtualNetHosts) != 1 || summary.ManualVirtualNetHosts[0] != "easytier.home.arpa" {
		t.Fatalf("ManualVirtualNetHosts = %v", summary.ManualVirtualNetHosts)
	}
}
