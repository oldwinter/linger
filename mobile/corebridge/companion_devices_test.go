package corebridge

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

// TestCompanionDevicesListAndRevoke drives the Settings "Paired devices" flow
// end to end: PIN-pair with a Companion host, list its paired devices, revoke a
// peer, and confirm the settings scope reflects the shorter list.
func TestCompanionDevicesListAndRevoke(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "android",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	dispatch := func(typ string, payload any) map[string]any {
		t.Helper()
		var raw json.RawMessage
		if payload != nil {
			raw, _ = json.Marshal(payload)
		}
		req, _ := json.Marshal(ActionRequest{ID: typ, Type: typ, Payload: raw})
		out, dErr := rt.Dispatch(req)
		if dErr != nil {
			t.Fatalf("%s: %v (%s)", typ, dErr, string(out))
		}
		var env struct {
			OK   bool           `json:"ok"`
			Data map[string]any `json:"data"`
		}
		if err := json.Unmarshal(out, &env); err != nil || !env.OK {
			t.Fatalf("%s: unexpected envelope %s (%v)", typ, string(out), err)
		}
		return env.Data
	}

	probe := dispatch("pair.probePin", map[string]any{"base_url": srv.URL})
	fp, _ := probe["observed_fingerprint"].(string)
	dispatch("pair.withPin", map[string]any{
		"base_url":     srv.URL,
		"pin":          srv.PairPIN,
		"confirmed_fp": fp,
	})

	listed := dispatch("companion.devices", nil)
	devices, _ := listed["devices"].([]any)
	if len(devices) < 2 {
		t.Fatalf("expected seeded paired devices, got %v", listed)
	}
	peerID := ""
	for _, d := range devices {
		dev, _ := d.(map[string]any)
		if current, _ := dev["is_current"].(bool); !current {
			peerID, _ = dev["device_id"].(string)
			break
		}
	}
	if peerID == "" {
		t.Fatalf("expected a non-current peer device in %v", devices)
	}

	revoked := dispatch("companion.revokeDevice", map[string]any{"device_id": peerID})
	if revoked["device_id"] != peerID {
		t.Fatalf("revoke echoed %v, want %q", revoked["device_id"], peerID)
	}

	snapRaw, err := rt.Snapshot([]byte(`{"scopes":["settings"]}`))
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	var snap struct {
		Data struct {
			Settings struct {
				CompanionDevices []struct {
					DeviceID string `json:"device_id"`
				} `json:"companion_devices"`
			} `json:"settings"`
		} `json:"data"`
	}
	if err := json.Unmarshal(snapRaw, &snap); err != nil {
		t.Fatalf("decode settings snapshot: %v", err)
	}
	got := snap.Data.Settings.CompanionDevices
	if len(got) != len(devices)-1 {
		t.Fatalf("expected %d devices after revoke, got %d (%s)", len(devices)-1, len(got), string(snapRaw))
	}
	for _, d := range got {
		if d.DeviceID == peerID {
			t.Fatalf("revoked device %q still listed", peerID)
		}
	}

	req, _ := json.Marshal(ActionRequest{Type: "companion.revokeDevice", Payload: json.RawMessage(`{"device_id":"  "}`)})
	if out, dErr := rt.Dispatch(req); dErr == nil {
		t.Fatalf("expected blank device_id to be rejected, got %s", string(out))
	}
}

type installFailHost struct {
	*fakeHostBridge
	code string
}

func (h installFailHost) CallHost(reqJSON []byte) ([]byte, error) {
	var req HostCallRequest
	if err := json.Unmarshal(reqJSON, &req); err == nil && req.Op == "updater.installApk" {
		return json.Marshal(HostCallResponse{V: SchemaVersion, OK: false, Code: h.code, Message: "native " + h.code})
	}
	return h.fakeHostBridge.CallHost(reqJSON)
}

// TestInstallAPKMapsNativeFailureCodes keeps native installer failures
// distinguishable in updater.Snapshot.ErrorCode instead of collapsing them to
// the generic "network" fallback of updater.CodeOf.
func TestInstallAPKMapsNativeFailureCodes(t *testing.T) {
	t.Parallel()
	cases := map[string]updater.ErrorCode{
		"PermissionRequired": updater.ErrCodePermissionRequired,
		"SignatureConflict":  updater.ErrCodeSignatureConflict,
		"InvalidApk":         updater.ErrCodeInstallFailed,
	}
	for hostCode, want := range cases {
		platform := hostUpdaterPlatform{host: installFailHost{fakeHostBridge: newFakeHostBridge(), code: hostCode}}
		err := platform.InstallAPK(t.Context(), "/tmp/updates/app.apk")
		if got := updater.CodeOf(err); got != want {
			t.Fatalf("host code %q mapped to %q, want %q (err=%v)", hostCode, got, want, err)
		}
	}
}
