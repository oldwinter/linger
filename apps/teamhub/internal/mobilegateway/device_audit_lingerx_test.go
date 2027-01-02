package mobilegateway

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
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

	// 2. AppendStrict rejects absolute & relative paths, URLs, tokens, shell commands,
	// credential keywords, free-form sentences, CJK prose, control chars, and >32 rune labels.
	badLabels := []string{
		"/Users/alice/Documents/secret.md",
		`C:\Users\bob\secrets.env`,
		`\\fileserver\share\private`,
		"../.ssh/id_ed25519",
		"Users/alice/secret.txt",
		"docs/taxes/2026.pdf",
		`foo\bar\secret.key`,
		"Please transfer five thousand dollars tomorrow",
		"Hello Alice please check my bank account",
		"\u8bf7\u5e2e\u6211\u628a\u6628\u5929\u548c\u5f20\u4e09\u7684\u804a\u5929\u8bb0\u5f55\u53d1\u5230\u90ae\u7bb1",
		strings.Join([]string{"sk", "live", "abcdefghijklmnopqrstuvwx"}, "_"),
		"Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
		"sk-proj-1234567890abcdef",
		"ghp_1234567890abcdef123456",
		"https://relay.example.com:8443/v1?token=abc",
		"wss://relay.example.com",
		"phone && rm -rf /tmp/x",
		"Device\nInjectedLine",
		"a.b.c",
		".env",
		"my secret password",
		"Send money to Bob right now",
		"alice@example.com",
		"hello, world!",
		"sudo rm rf tmp",
		"   ",
		"---",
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

	// Legitimate short bilingual display labels pass CheckAuditLabelSafety cleanly.
	goodLabels := []string{
		"iPhone 16 Pro",
		"iPad mini (\u5bb6\u91cc)",
		"\u5bb6\u91cc\u4e3b\u8282\u70b9",
		"Office Relay 1",
		"\u5ba2\u5385\u7684\u4e3b\u7528 iPad",
		"\u5de5\u4f5c MacBook Air",
	}
	for _, good := range goodLabels {
		if err := CheckAuditLabelSafety(good); err != nil {
			t.Fatalf("expected valid display label %q to pass, got %v", good, err)
		}
	}

	// Nothing was persisted to disk for rejected entries.
	if _, err := os.Stat(auditPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected entries must never create or write audit file, stat err=%v", err)
	}

	// 3. RecordSafe blanks unsafe labels ("") instead of storing sensitive text
	// or dropping critical security events.
	recorded, err := store.RecordSafe(DeviceAuditEntry{
		DeviceID:   "phone_1",
		DeviceName: "../.ssh/id_ed25519",
		EventType:  DeviceAuditEventRevokedInactive90d,
		Outcome:    DeviceAuditOutcomeWarning,
		RelayLabel: "Please transfer five thousand dollars tomorrow",
	})
	if err != nil {
		t.Fatalf("RecordSafe failed: %v", err)
	}
	if recorded.DeviceName != "" || recorded.RelayLabel != "" {
		t.Fatalf("expected unsafe labels to be blanked out, got %+v", recorded)
	}
	recordedCJK, err := store.RecordSafe(DeviceAuditEntry{
		DeviceID:   "phone_2",
		DeviceName: "\u8bf7\u5e2e\u6211\u628a\u6628\u5929\u548c\u5f20\u4e09\u7684\u804a\u5929\u8bb0\u5f55\u53d1\u5230\u90ae\u7bb1",
		EventType:  DeviceAuditEventConnected,
		Outcome:    DeviceAuditOutcomeOK,
		RelayLabel: strings.Join([]string{"sk", "live", "abcdefghijklmnopqrstuvwx"}, "_"),
	})
	if err != nil {
		t.Fatalf("RecordSafe CJK/token failed: %v", err)
	}
	if recordedCJK.DeviceName != "" || recordedCJK.RelayLabel != "" {
		t.Fatalf("expected unsafe CJK prose and secret token to be blanked out, got %+v", recordedCJK)
	}
	rawDisk, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatalf("read audit file: %v", err)
	}
	for _, leaked := range []string{"id_ed25519", ".ssh", "five thousand", "abcdefghijklmnopqrstuvwx", "\u804a\u5929\u8bb0\u5f55"} {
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

func TestDeviceAuditOverCapTailReadAndAppendPreservesNewest(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	auditPath := filepath.Join(dir, "mobile-device-audit-lingerx.jsonl")
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)

	// Pre-seed a valid JSONL file strictly larger than 256 KiB (~340 KiB).
	const seededCount = 2200
	var raw bytes.Buffer
	for i := range seededCount {
		ts := now.Add(-time.Duration(seededCount-i) * time.Minute).Format(time.RFC3339)
		fmt.Fprintf(
			&raw,
			`{"id":"over_%04d","occurred_at":"%s","device_id":"phone_tail","device_name":"Studio Phone","event_type":"device_connected","outcome":"ok","relay_label":"Home Primary"}`+"\n",
			i,
			ts,
		)
	}
	if raw.Len() <= DeviceAuditMaxFileBytes {
		t.Fatalf("expected seeded JSONL > %d bytes, got %d", DeviceAuditMaxFileBytes, raw.Len())
	}
	if err := os.WriteFile(auditPath, raw.Bytes(), 0o600); err != nil {
		t.Fatalf("write oversized audit file: %v", err)
	}

	// Reading from a fresh store must keep the newest tail entries (never oldest byte 0)
	// without modifying disk.
	store := NewDeviceAuditStore(auditPath, func() time.Time { return now })
	entries := store.Entries()
	if len(entries) != DeviceAuditMaxEntries {
		t.Fatalf("expected %d newest entries, got %d", DeviceAuditMaxEntries, len(entries))
	}
	if entries[0].ID != "over_2199" || entries[len(entries)-1].ID != "over_1700" {
		t.Fatalf("expected newest tail [over_2199..over_1700], got first=%s last=%s", entries[0].ID, entries[len(entries)-1].ID)
	}
	if st, err := os.Stat(auditPath); err != nil || int(st.Size()) != raw.Len() {
		t.Fatalf("read-only Entries() mutated oversized file: size=%d want=%d err=%v", st.Size(), raw.Len(), err)
	}

	// Appending one more entry preserves both newest pre-seeded tail entries and
	// the new entry while compacting on-disk size to <= 256 KiB.
	if _, err := store.AppendStrict(DeviceAuditEntry{
		ID:         "over_new_tail",
		OccurredAt: now.Format(time.RFC3339),
		DeviceID:   "phone_tail",
		DeviceName: "Studio Phone",
		EventType:  DeviceAuditEventDisconnected,
		Outcome:    DeviceAuditOutcomeOK,
		RelayLabel: "Home Primary",
	}); err != nil {
		t.Fatalf("AppendStrict over cap: %v", err)
	}

	after := store.Entries()
	if len(after) != DeviceAuditMaxEntries {
		t.Fatalf("expected %d entries after append, got %d", DeviceAuditMaxEntries, len(after))
	}
	if after[0].ID != "over_new_tail" || after[1].ID != "over_2199" || after[len(after)-1].ID != "over_1701" {
		t.Fatalf("unexpected entries after append: first=%s second=%s last=%s", after[0].ID, after[1].ID, after[len(after)-1].ID)
	}
	st, err := os.Stat(auditPath)
	if err != nil {
		t.Fatalf("stat compacted audit file: %v", err)
	}
	if st.Size() > DeviceAuditMaxFileBytes {
		t.Fatalf("compacted audit file exceeded 256 KiB: %d bytes", st.Size())
	}
}

func TestDeviceAuditOverCapTailBoundaries(t *testing.T) {
	t.Parallel()
	now := time.Date(2027, 1, 2, 12, 0, 0, 0, time.UTC)
	makeLine := func(id string, ts time.Time) string {
		return fmt.Sprintf(
			`{"id":"%s","occurred_at":"%s","device_id":"phone_boundary","device_name":"Studio Phone","event_type":"device_connected","outcome":"ok","relay_label":"Home Primary"}`+"\n",
			id,
			ts.Format(time.RFC3339),
		)
	}

	t.Run("exact_line_boundary_preserves_first_and_newest", func(t *testing.T) {
		t.Parallel()
		auditPath := filepath.Join(t.TempDir(), "exact-boundary.jsonl")
		olderLine := makeLine("boundary_older", now.Add(-10*time.Minute))
		firstInWindow := makeLine("boundary_first", now.Add(-5*time.Minute))
		newestLine := makeLine("boundary_newest", now.Add(-1*time.Minute))

		fillerLen := DeviceAuditMaxFileBytes - len(firstInWindow) - len(newestLine)
		if fillerLen <= 1 {
			t.Fatalf("unexpected non-positive fillerLen %d", fillerLen)
		}
		tail := firstInWindow + strings.Repeat(" ", fillerLen-1) + "\n" + newestLine
		if len(tail) != DeviceAuditMaxFileBytes {
			t.Fatalf("tail len = %d, want %d", len(tail), DeviceAuditMaxFileBytes)
		}
		content := olderLine + tail
		offset := len(content) - DeviceAuditMaxFileBytes
		if content[offset-1] != '\n' {
			t.Fatalf("expected byte at offset-1 (%d) to be newline, got %q", offset-1, content[offset-1])
		}
		if !strings.HasPrefix(content[offset:], firstInWindow) {
			t.Fatal("expected tail window to start directly at boundary_first record")
		}
		if err := os.WriteFile(auditPath, []byte(content), 0o600); err != nil {
			t.Fatalf("write boundary audit file: %v", err)
		}

		entries, err := readDeviceAuditFile(auditPath, now)
		if err != nil {
			t.Fatalf("readDeviceAuditFile failed: %v", err)
		}
		if len(entries) != 2 || entries[0].ID != "boundary_first" || entries[1].ID != "boundary_newest" {
			t.Fatalf("expected [boundary_first, boundary_newest] to survive boundary read, got %+v", entries)
		}

		store := NewDeviceAuditStore(auditPath, func() time.Time { return now })
		if _, err := store.AppendStrict(DeviceAuditEntry{
			ID:         "boundary_appended",
			OccurredAt: now.Format(time.RFC3339),
			DeviceID:   "phone_boundary",
			DeviceName: "Studio Phone",
			EventType:  DeviceAuditEventDisconnected,
			Outcome:    DeviceAuditOutcomeOK,
			RelayLabel: "Home Primary",
		}); err != nil {
			t.Fatalf("AppendStrict after boundary read failed: %v", err)
		}

		after := store.Entries()
		if len(after) != 3 || after[0].ID != "boundary_appended" || after[1].ID != "boundary_newest" || after[2].ID != "boundary_first" {
			t.Fatalf("expected [boundary_appended, boundary_newest, boundary_first], got %+v", after)
		}
		st, err := os.Stat(auditPath)
		if err != nil {
			t.Fatalf("stat compacted boundary file: %v", err)
		}
		if st.Size() > DeviceAuditMaxFileBytes {
			t.Fatalf("compacted boundary file exceeded 256 KiB: %d bytes", st.Size())
		}
	})

	t.Run("mid_line_oversized_prefix_keeps_newest", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name      string
			prefixLen int
			newestID  string
		}{
			{name: "prefix_over_256kib", prefixLen: DeviceAuditMaxFileBytes + 50, newestID: "mid_newest_over"},
			{name: "prefix_near_256kib", prefixLen: DeviceAuditMaxFileBytes - 10, newestID: "mid_newest_near"},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				auditPath := filepath.Join(t.TempDir(), tc.name+".jsonl")
				newestLine := makeLine(tc.newestID, now.Add(-time.Minute))
				var buf bytes.Buffer
				buf.Grow(tc.prefixLen + 1 + len(newestLine))
				buf.Write(bytes.Repeat([]byte("x"), tc.prefixLen))
				buf.WriteByte('\n')
				buf.WriteString(newestLine)

				content := buf.Bytes()
				if len(content) <= DeviceAuditMaxFileBytes {
					t.Fatalf("expected over-cap content > %d, got %d", DeviceAuditMaxFileBytes, len(content))
				}
				offset := len(content) - DeviceAuditMaxFileBytes
				if content[offset-1] == '\n' {
					t.Fatalf("expected non-newline byte at offset-1 (%d)", offset-1)
				}
				if err := os.WriteFile(auditPath, content, 0o600); err != nil {
					t.Fatalf("write mid-line file: %v", err)
				}

				entries, err := readDeviceAuditFile(auditPath, now)
				if err != nil {
					t.Fatalf("readDeviceAuditFile failed: %v", err)
				}
				if len(entries) != 1 || entries[0].ID != tc.newestID {
					t.Fatalf("expected only %s to survive mid-line tail read, got %+v", tc.newestID, entries)
				}
			})
		}
	})

	t.Run("single_corrupted_over_cap_line_without_separator", func(t *testing.T) {
		t.Parallel()
		newestLine := makeLine("corrupt_joined", now.Add(-time.Minute))
		cases := []struct {
			name   string
			suffix string
		}{
			{name: "with_trailing_newline", suffix: newestLine},
			{name: "without_any_newline", suffix: strings.TrimSuffix(newestLine, "\n")},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				auditPath := filepath.Join(t.TempDir(), tc.name+".jsonl")
				content := append(bytes.Repeat([]byte("x"), DeviceAuditMaxFileBytes-10), []byte(tc.suffix)...)
				if len(content) <= DeviceAuditMaxFileBytes {
					t.Fatalf("expected over-cap corrupted line > %d, got %d", DeviceAuditMaxFileBytes, len(content))
				}
				if err := os.WriteFile(auditPath, content, 0o600); err != nil {
					t.Fatalf("write corrupted line file: %v", err)
				}

				entries, err := readDeviceAuditFile(auditPath, now)
				if err != nil {
					t.Fatalf("expected nil error for single corrupted over-cap line, got %v", err)
				}
				if len(entries) != 0 {
					t.Fatalf("expected empty slice for single corrupted over-cap line, got %+v", entries)
				}
			})
		}
	})

	t.Run("exact_cap_preserves_all_records", func(t *testing.T) {
		t.Parallel()
		firstLine := makeLine("exact_first", now.Add(-5*time.Minute))
		midLine := makeLine("exact_mid", now.Add(-3*time.Minute))
		lastLine := makeLine("exact_last", now.Add(-1*time.Minute))

		cases := []struct {
			name string
			last string
		}{
			{name: "trailing_newline", last: lastLine},
			{name: "no_trailing_newline", last: strings.TrimSuffix(lastLine, "\n")},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				auditPath := filepath.Join(t.TempDir(), tc.name+".jsonl")
				padLen := DeviceAuditMaxFileBytes - len(firstLine) - len(midLine) - len(tc.last)
				if padLen <= 1 {
					t.Fatalf("unexpected non-positive padLen %d", padLen)
				}
				content := firstLine + strings.Repeat(" ", padLen-1) + "\n" + midLine + tc.last
				if len(content) != DeviceAuditMaxFileBytes {
					t.Fatalf("exact-cap content len = %d, want %d", len(content), DeviceAuditMaxFileBytes)
				}
				if err := os.WriteFile(auditPath, []byte(content), 0o600); err != nil {
					t.Fatalf("write exact-cap file: %v", err)
				}

				entries, err := readDeviceAuditFile(auditPath, now)
				if err != nil {
					t.Fatalf("readDeviceAuditFile exact cap failed: %v", err)
				}
				if len(entries) != 3 || entries[0].ID != "exact_first" || entries[1].ID != "exact_mid" || entries[2].ID != "exact_last" {
					t.Fatalf("expected all 3 exact-cap records preserved, got %+v", entries)
				}
			})
		}

		t.Run("full_cap_single_line_no_err_too_long", func(t *testing.T) {
			t.Parallel()
			auditPath := filepath.Join(t.TempDir(), "exact-cap-single-line.jsonl")
			singleRecord := strings.TrimSuffix(makeLine("exact_single_line", now.Add(-time.Minute)), "\n")
			content := strings.Repeat(" ", DeviceAuditMaxFileBytes-len(singleRecord)) + singleRecord
			if len(content) != DeviceAuditMaxFileBytes {
				t.Fatalf("single-line exact-cap len = %d, want %d", len(content), DeviceAuditMaxFileBytes)
			}
			if err := os.WriteFile(auditPath, []byte(content), 0o600); err != nil {
				t.Fatalf("write single-line exact-cap file: %v", err)
			}

			entries, err := readDeviceAuditFile(auditPath, now)
			if err != nil {
				t.Fatalf("readDeviceAuditFile single-line exact cap failed: %v", err)
			}
			if len(entries) != 1 || entries[0].ID != "exact_single_line" {
				t.Fatalf("expected exact_single_line to survive 256 KiB single-line scan, got %+v", entries)
			}
		})
	})
}

func TestDeviceAuditConnectAndDisconnectLifecycleOnce(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	key, err := NewStaticKey([]byte("fedcba9876543210fedcba9876543210"))
	if err != nil {
		t.Fatalf("static key: %v", err)
	}
	phoneStatic, err := cipherSuite.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatalf("phone keypair: %v", err)
	}
	phones := &fakePhones{
		known: map[string]Phone{
			string(phoneStatic.Public): {ID: "phone_1", SessionDigest: []byte("digest-1")},
		},
		invites: map[string]bool{},
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	gw := New(Config{
		Key:                    key,
		RelayChainSettingsPath: filepath.Join(dir, "mobile-relay-chain.json"),
	}, http.NotFoundHandler(), phones, logger)
	store := NewDeviceAuditStore(filepath.Join(dir, "mobile-device-audit-lingerx.jsonl"), nil)
	gw.ConfigureDeviceAudit(store)
	gw.AttachPhoneInactivityGuard(nil)
	gw.RememberAuditDeviceName("phone_1", "iPhone 16 Pro")
	if _, err := gw.AddRelayChainEntry(RelayChainEntry{
		ID:      "relay_home",
		Label:   "Home Primary",
		URL:     "wss://home.example.com",
		Enabled: true,
	}, ""); err != nil {
		t.Fatalf("add relay: %v", err)
	}

	// 1. Relay-backed connect + disconnect records both device_connected and exactly one device_disconnected.
	serverPipe, clientPipe := newPipe()
	wrapped := gw.wrapRelayWire(serverPipe, &relayLink{url: "wss://home.example.com"})
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		gw.serve(context.Background(), wrapped, "relay")
	}()

	phone := dialPhone(t, clientPipe, gw.PublicKey(), phoneStatic, helloPayload{Type: "resume"})
	if phone.hello.Type != "welcome" {
		t.Fatalf("expected welcome, got %+v", phone.hello)
	}
	deadline := time.Now().Add(2 * time.Second)
	for !gw.Connected()["phone_1"] && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if !gw.Connected()["phone_1"] {
		t.Fatal("expected phone_1 to be tracked as connected")
	}

	// Trigger concurrent duplicate Close() calls and peer close to verify sync.Once deduplication under -race.
	var closeWG sync.WaitGroup
	for range 4 {
		closeWG.Add(1)
		go func() {
			defer closeWG.Done()
			wrapped.Close(closeNormal, "")
		}()
	}
	clientPipe.Close(closeNormal, "")
	closeWG.Wait()
	<-serveDone

	entries := store.Entries()
	var connectedCount, disconnectedCount int
	var disconnectEntry DeviceAuditEntry
	for _, e := range entries {
		switch e.EventType {
		case DeviceAuditEventConnected:
			connectedCount++
		case DeviceAuditEventDisconnected:
			disconnectedCount++
			disconnectEntry = e
		}
	}
	if connectedCount != 1 || disconnectedCount != 1 {
		t.Fatalf("expected 1 connected and 1 disconnected entry, got connected=%d disconnected=%d entries=%+v", connectedCount, disconnectedCount, entries)
	}
	if disconnectEntry.DeviceID != "phone_1" ||
		disconnectEntry.DeviceName != "iPhone 16 Pro" ||
		disconnectEntry.RelayLabel != "Home Primary" ||
		disconnectEntry.Outcome != DeviceAuditOutcomeOK {
		t.Fatalf("unexpected disconnect audit entry: %+v", disconnectEntry)
	}

	// 2. Unauthenticated handshake close must never record device_disconnected.
	unknownStatic, err := cipherSuite.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatalf("unknown keypair: %v", err)
	}
	badServerPipe, badClientPipe := newPipe()
	badWrapped := gw.wrapSessionWire(badServerPipe, nil)
	badDone := make(chan struct{})
	go func() {
		defer close(badDone)
		gw.serve(context.Background(), badWrapped, "lan")
	}()
	badPhone := dialPhone(t, badClientPipe, gw.PublicKey(), unknownStatic, helloPayload{Type: "resume"})
	if badPhone.hello.Type != "error" {
		t.Fatalf("expected error welcome for unknown phone, got %+v", badPhone.hello)
	}
	badClientPipe.Close(closeNormal, "")
	<-badDone

	disconnectedAfterRefused := 0
	for _, e := range store.Entries() {
		if e.EventType == DeviceAuditEventDisconnected {
			disconnectedAfterRefused++
		}
	}
	if disconnectedAfterRefused != 1 {
		t.Fatalf("unauthenticated close must not add device_disconnected, got %d", disconnectedAfterRefused)
	}
}
