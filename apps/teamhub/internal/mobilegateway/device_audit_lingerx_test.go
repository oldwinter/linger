package mobilegateway

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestDeviceAuditNegativePrivacyAndUnknownFieldsRejected(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	auditPath := filepath.Join(dir, "audit-dir", "mobile-device-audit-lingerx.jsonl")
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	store := NewDeviceAuditStore(auditPath, func() time.Time { return now })

	// 1. Strict JSON decoder rejects any extra or privacy-bearing field.
	forbiddenPayloads := []string{
		`{"event_type":"device_connected","outcome":"ok","message":"hello secret chat"}`,
		`{"event_type":"device_connected","outcome":"ok","prompt":"summarize my taxes"}`,
		`{"event_type":"device_connected","outcome":"ok","command":"cat /etc/passwd"}`,
		`{"event_type":"device_connected","outcome":"ok","path":"/Users/alice/private.txt"}`,
		`{"event_type":"device_connected","outcome":"ok","body":"conversation body"}`,
		`{"event_type":"device_connected","outcome":"ok","payload":"raw payload"}`,
		`{"event_type":"device_connected","outcome":"ok","token":"secret-bearer"}`,
		`{"event_type":"device_connected","outcome":"ok","secret":"top-secret"}`,
		`{"event_type":"device_connected","outcome":"ok","url":"wss://relay.example.com?token=123"}`,
		`{"event_type":"unknown_event","outcome":"ok"}`,
		`{"event_type":"device_connected","outcome":"unknown_outcome"}`,
	}
	for _, raw := range forbiddenPayloads {
		if _, err := DecodeDeviceAuditEntry(strings.NewReader(raw), now); err == nil {
			t.Fatalf("expected strict decoder to reject payload: %s", raw)
		}
	}

	// 2. AppendStrict rejects sensitive paths, URLs, tokens, shell commands, control chars, and >80 rune labels.
	badLabels := []string{
		"/Users/alice/Documents/secret.md",
		`C:\Users\bob\secrets.env`,
		`\\fileserver\share\private`,
		"Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
		"sk-proj-1234567890abcdef",
		"ghp_1234567890abcdef123456",
		"https://relay.example.com:8443/v1?token=abc",
		"wss://relay.example.com",
		"phone && rm -rf /tmp/x",
		"Device\nInjectedLine",
		strings.Repeat("a", DeviceAuditMaxLabelRunes+1),
	}
	for _, bad := range badLabels {
		if _, err := store.AppendStrict(DeviceAuditEntry{
			DeviceID:   "phone_1",
			DeviceName: bad,
			EventType:  DeviceAuditEventConnected,
			Outcome:    DeviceAuditOutcomeOK,
		}); !errors.Is(err, ErrDeviceAuditPrivacyViolation) {
			t.Fatalf("expected ErrDeviceAuditPrivacyViolation for deviceName %q, got %v", bad, err)
		}
		if _, err := store.AppendStrict(DeviceAuditEntry{
			EventType:  DeviceAuditEventRelaySwitched,
			Outcome:    DeviceAuditOutcomeOK,
			RelayLabel: bad,
		}); !errors.Is(err, ErrDeviceAuditPrivacyViolation) {
			t.Fatalf("expected ErrDeviceAuditPrivacyViolation for relayLabel %q, got %v", bad, err)
		}
	}

	// Nothing was persisted to disk for rejected entries.
	if _, err := os.Stat(auditPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected entries must never create or write audit file, stat err=%v", err)
	}

	// 3. RecordSafe sanitizes unsafe system labels into safe fallback labels without leaking secrets.
	recorded, err := store.RecordSafe(DeviceAuditEntry{
		DeviceID:   "phone_1",
		DeviceName: "/Users/alice/Desktop/my-phone",
		EventType:  DeviceAuditEventConnected,
		Outcome:    DeviceAuditOutcomeOK,
		RelayLabel: "https://relay.example.com?token=supersecret",
	})
	if err != nil {
		t.Fatalf("RecordSafe failed: %v", err)
	}
	if recorded.DeviceName != "Paired Device" || recorded.RelayLabel != "Relay" {
		t.Fatalf("expected sanitized fallbacks, got %+v", recorded)
	}
	rawDisk, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read audit file: %v", err)
	}
	for _, leaked := range []string{"/Users/alice", "supersecret", "https://", "token="} {
		if strings.Contains(string(rawDisk), leaked) {
			t.Fatalf("disk JSONL leaked forbidden string %q: %s", leaked, string(rawDisk))
		}
	}
	fileInfo, err := os.Stat(auditPath)
	if err != nil {
		t.Fatalf("stat audit file: %v", err)
	}
	if perm := fileInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("audit file perm = %o, want 0600", perm)
	}
	dirInfo, err := os.Stat(filepath.Dir(auditPath))
	if err != nil {
		t.Fatalf("stat audit dir: %v", err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("audit dir perm = %o, want 0700", perm)
	}
}

func TestDeviceAudit30DayAnd500EntryRetentionAndReadOnlyMalformedSkip(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	auditPath := filepath.Join(dir, "mobile-device-audit-lingerx.jsonl")
	var (
		clockMu    sync.Mutex
		currentNow = time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return currentNow
	}
	store := NewDeviceAuditStore(auditPath, nowFn)

	// Insert 530 entries within 30 days + 5 expired entries older than 30 days.
	for i := range 5 {
		_, err := store.AppendStrict(DeviceAuditEntry{
			ID:         fmt.Sprintf("expired_%d", i),
			OccurredAt: currentNow.Add(-(30*24*time.Hour + time.Minute + time.Duration(i)*time.Hour)).Format(time.RFC3339),
			DeviceID:   "phone_old",
			DeviceName: "Old Phone",
			EventType:  DeviceAuditEventDisconnected,
			Outcome:    DeviceAuditOutcomeOK,
		})
		if err != nil {
			t.Fatalf("append expired %d: %v", i, err)
		}
	}
	for i := range 530 {
		_, err := store.AppendStrict(DeviceAuditEntry{
			ID:         fmt.Sprintf("ev_%03d", i),
			OccurredAt: currentNow.Add(-time.Duration(530-i) * time.Minute).Format(time.RFC3339),
			DeviceID:   "phone_1",
			DeviceName: "Studio Phone",
			EventType:  DeviceAuditEventConnected,
			Outcome:    DeviceAuditOutcomeOK,
			RelayLabel: "Home Primary",
		})
		if err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
	}

	entries := store.Entries()
	if len(entries) != DeviceAuditMaxEntries {
		t.Fatalf("expected hard cap %d entries, got %d", DeviceAuditMaxEntries, len(entries))
	}
	// Returned newest-first: ev_529 first, ev_030 last.
	if entries[0].ID != "ev_529" || entries[len(entries)-1].ID != "ev_030" {
		t.Fatalf("unexpected retention window ordering: first=%s last=%s", entries[0].ID, entries[len(entries)-1].ID)
	}
	rawDisk, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read audit file: %v", err)
	}
	if len(rawDisk) > DeviceAuditMaxFileBytes {
		t.Fatalf("on-disk JSONL exceeded 256 KiB cap: %d bytes", len(rawDisk))
	}

	// Advancing clock by 31 days prunes all old entries on read without modifying disk.
	clockMu.Lock()
	currentNow = currentNow.Add(31 * 24 * time.Hour)
	clockMu.Unlock()
	if pruned := store.Entries(); len(pruned) != 0 {
		t.Fatalf("expected 0 entries after 31 days, got %d", len(pruned))
	}
	rawAfterRead, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("re-read audit file: %v", err)
	}
	if !bytes.Equal(rawDisk, rawAfterRead) {
		t.Fatal("read-only Entries() modified the on-disk audit file")
	}

	// Malformed and privacy-violating lines on disk are skipped cleanly without corrupting disk.
	clockMu.Lock()
	currentNow = time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	clockMu.Unlock()
	corruptContent := strings.Join([]string{
		`{"id":"good_1","occurred_at":"2027-01-02T11:00:00Z","device_id":"p1","device_name":"My Phone","event_type":"device_paired","outcome":"ok"}`,
		`not-valid-json{{{`,
		`{"id":"bad_extra","occurred_at":"2027-01-02T11:10:00Z","event_type":"device_connected","outcome":"ok","prompt":"leaked prompt"}`,
		`{"id":"bad_path","occurred_at":"2027-01-02T11:15:00Z","device_name":"/Users/secret/key","event_type":"device_connected","outcome":"ok"}`,
		`{"id":"good_2","occurred_at":"2027-01-02T11:30:00Z","event_type":"relay_disabled","outcome":"ok","relay_label":"Backup Relay"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(auditPath, []byte(corruptContent), 0o600); err != nil {
		t.Fatalf("write mixed file: %v", err)
	}
	replayed := store.Entries()
	if len(replayed) != 2 || replayed[0].ID != "good_2" || replayed[1].ID != "good_1" {
		t.Fatalf("expected only 2 valid entries in newest-first order, got %+v", replayed)
	}
	afterReplay, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read after replay: %v", err)
	}
	if string(afterReplay) != corruptContent {
		t.Fatal("read-only replay mutated on-disk file")
	}
}

func TestComputeRelayImpactAndConcurrency(t *testing.T) {
	t.Parallel()
	status := RelayChainStatus{
		SelectionPolicy: RelaySelectionPriority,
		ActiveRelayID:   "relay_1",
		Relays: []RelayRuntimeStatus{
			{ID: "relay_1", Label: "Home Primary", URL: "wss://home.example.com", Enabled: true, Active: true},
			{ID: "relay_2", Label: "Backup Node", URL: "https://203.0.113.20:8443", Enabled: false},
		},
	}
	activeDevices := []ActiveDeviceSummary{
		{DeviceID: "phone_relay", DeviceName: "Travel Phone"},
		{DeviceID: "phone_offline", DeviceName: "Spare Tablet"},
		{DeviceID: "phone_lan", DeviceName: "Desk Phone"},
	}
	sessions := []ConnectedDeviceSession{
		{PhoneID: "phone_relay", Route: "relay", RelayID: "relay_1", RelayURL: "wss://home.example.com", RelayLabel: "Home Primary"},
		{PhoneID: "phone_lan", Route: "lan"},
	}

	// Disabling the ONLY enabled relay impacts the live relay device AND the remote-only offline device,
	// while the LAN-connected device is not at remote-only risk.
	preview, err := ComputeRelayImpact(status, "relay_1", "disable", activeDevices, sessions)
	if err != nil {
		t.Fatalf("ComputeRelayImpact failed: %v", err)
	}
	if !preview.WouldLeaveNoEnabledRelays || preview.RemainingEnabledRelays != 0 || preview.ConnectedViaRelayCount != 1 || preview.AffectedCount != 2 {
		t.Fatalf("unexpected impact preview: %+v", preview)
	}
	if preview.AffectedDevices[0].DeviceID != "phone_relay" || !preview.AffectedDevices[0].ConnectedViaRelay {
		t.Fatalf("expected live relay device first: %+v", preview.AffectedDevices)
	}
	if preview.AffectedDevices[1].DeviceID != "phone_offline" || !preview.AffectedDevices[1].RemoteOnlyRisk {
		t.Fatalf("expected remote-only device second: %+v", preview.AffectedDevices)
	}

	// Removing disabled backup relay leaves relay_1 enabled -> 0 affected devices.
	backupPreview, err := ComputeRelayImpact(status, "relay_2", "remove", activeDevices, sessions)
	if err != nil {
		t.Fatalf("backup preview failed: %v", err)
	}
	if backupPreview.WouldLeaveNoEnabledRelays || backupPreview.RemainingEnabledRelays != 1 || backupPreview.AffectedCount != 0 {
		t.Fatalf("expected 0 affected devices for disabled backup relay: %+v", backupPreview)
	}

	if _, err := ComputeRelayImpact(status, "missing", "disable", activeDevices, sessions); !errors.Is(err, ErrRelayNotFound) {
		t.Fatalf("expected ErrRelayNotFound, got %v", err)
	}
	if _, err := ComputeRelayImpact(status, "relay_1", "bogus", activeDevices, sessions); !errors.Is(err, ErrRelayChainInvalid) {
		t.Fatalf("expected ErrRelayChainInvalid, got %v", err)
	}

	// Concurrent store writes and reads under -race.
	store := NewDeviceAuditStore(filepath.Join(t.TempDir(), "race.jsonl"), nil)
	var wg sync.WaitGroup
	for worker := range 6 {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for step := range 15 {
				_, _ = store.RecordSafe(DeviceAuditEntry{
					DeviceID:   fmt.Sprintf("phone_%d", w),
					DeviceName: fmt.Sprintf("Device %d", w),
					EventType:  DeviceAuditEventConnected,
					Outcome:    DeviceAuditOutcomeOK,
					RelayLabel: fmt.Sprintf("Node %d", step),
				})
				_ = store.Entries()
			}
		}(worker)
	}
	wg.Wait()
	if got := len(store.Entries()); got != 90 {
		t.Fatalf("expected 90 recorded entries after concurrent writes, got %d", got)
	}
}
