package permission

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func TestCuaBlockedAppsStorePersistenceValidationAndFailClosed(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	store := NewCuaBlockedAppsStore(dir)
	fixedNow := time.Date(2026, 12, 27, 2, 0, 0, 0, time.UTC)
	store.SetNow(func() time.Time { return fixedNow })

	snap := store.Snapshot()
	if snap.FailClosed {
		t.Fatalf("missing store file should start cleanly, got fail_closed=%v", snap.FailClosed)
	}
	if len(snap.SystemEntries) != 4 {
		t.Fatalf("expected 4 immutable system protected apps, got %d", len(snap.SystemEntries))
	}
	if len(snap.Entries) != 0 {
		t.Fatalf("expected 0 user entries initially, got %d", len(snap.Entries))
	}

	var changedCount int
	store.SetOnChange(func() { changedCount++ })

	// Save with mixed case + duplicate entries -> normalized & deduplicated.
	saved, err := store.Save([]CuaBlockedAppEntry{
		{
			ID:        "preset-1password",
			Label:     "1Password",
			MatchKind: CuaMatchKindBundleID,
			Pattern:   "  Com.1Password.1Password  ",
			Source:    CuaBlockedSourcePreset,
		},
		{
			ID:        "dup-1password",
			Label:     "1Password Duplicate",
			MatchKind: CuaMatchKindBundleID,
			Pattern:   "com.1password.1password",
			Source:    CuaBlockedSourceCustom,
		},
		{
			Label:     "KeePassXC",
			MatchKind: CuaMatchKindWMClass,
			Pattern:   "org.keepassxc.KeePassXC",
			Source:    CuaBlockedSourcePicker,
		},
	})
	if err != nil {
		t.Fatalf("Save failed: %v", err)
	}
	if changedCount != 1 {
		t.Fatalf("expected onChange to fire once, got %d", changedCount)
	}
	if len(saved.Entries) != 2 {
		t.Fatalf("expected 2 deduplicated entries, got %d (%+v)", len(saved.Entries), saved.Entries)
	}
	if saved.Entries[0].Pattern != "com.1password.1password" {
		t.Fatalf("expected normalized lowercase pattern, got %q", saved.Entries[0].Pattern)
	}
	if saved.UpdatedAt != "2026-12-27T02:00:00Z" {
		t.Fatalf("unexpected updated_at %q", saved.UpdatedAt)
	}

	// Verify 0600 permissions on Unix.
	filePath := filepath.Join(dir, CuaBlockedAppsFileName)
	info, err := os.Stat(filePath)
	if err != nil {
		t.Fatalf("stat persisted file: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 permissions, got %#o", info.Mode().Perm())
	}

	// Reload in a fresh store instance -> hot matches immediately.
	reloaded := NewCuaBlockedAppsStore(dir)
	if reloaded.IsFailClosed() {
		t.Fatal("valid persisted store unexpectedly fail-closed")
	}
	if len(reloaded.Snapshot().Entries) != 2 {
		t.Fatalf("reloaded entries = %d, want 2", len(reloaded.Snapshot().Entries))
	}

	// Validation rejections: empty, wildcard, path traversal, too long, bad kind/source, over limit.
	invalidCases := []struct {
		name    string
		entries []CuaBlockedAppEntry
	}{
		{
			name:    "empty pattern",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "   "}},
		},
		{
			name:    "wildcard star",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "*"}},
		},
		{
			name:    "wildcard double star",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindBundleID, Pattern: "com.**"}},
		},
		{
			name:    "path traversal",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "../secret"}},
		},
		{
			name:    "slash path",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "/usr/bin/app"}},
		},
		{
			name:    "too long pattern",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: strings.Repeat("a", MaxCuaBlockedAppPatternLen+1)}},
		},
		{
			name:    "invalid match kind",
			entries: []CuaBlockedAppEntry{{MatchKind: "regex", Pattern: "1password"}},
		},
		{
			name:    "system source forbidden on user write",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindBundleID, Pattern: "com.example.app", Source: CuaBlockedSourceSystem}},
		},
		{
			name:    "control character",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "app\nname"}},
		},
		{
			name:    "punctuation only process",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: ".exe"}},
		},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, saveErr := store.Save(tc.entries); saveErr == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}

	// Over-limit rejection (>200 entries).
	tooMany := make([]CuaBlockedAppEntry, MaxCuaBlockedAppEntries+1)
	for i := range tooMany {
		tooMany[i] = CuaBlockedAppEntry{
			MatchKind: CuaMatchKindProcessName,
			Pattern:   "app-" + strings.Repeat("x", 2) + string(rune('a'+(i%26))) + string(rune('0'+(i/26)%10)) + string(rune('0'+(i/260)%10)),
			Source:    CuaBlockedSourceCustom,
		}
	}
	if _, err := store.Save(tooMany); err == nil {
		t.Fatalf("expected error for >%d entries", MaxCuaBlockedAppEntries)
	}

	// Corrupt file on disk -> MUST fail closed (never silently treat as empty!).
	if err := os.WriteFile(filePath, []byte(`{"version":1,"entries":[broken`), 0o600); err != nil {
		t.Fatalf("write corrupt file: %v", err)
	}
	corruptStore := NewCuaBlockedAppsStore(dir)
	if !corruptStore.IsFailClosed() {
		t.Fatal("corrupted cua-blocked-apps.json MUST enter fail-closed state")
	}
	corruptSnap := corruptStore.Snapshot()
	if !corruptSnap.FailClosed || corruptSnap.FailClosedReason == "" {
		t.Fatalf("expected FailClosed snapshot metadata, got %+v", corruptSnap)
	}
	if matched, _, fc, _ := corruptStore.MatchIdentity(CuaAppIdentity{AppName: "Calculator", BundleID: "com.apple.calculator"}); !matched || !fc {
		t.Fatalf("fail-closed store must block arbitrary apps, got matched=%v failClosed=%v", matched, fc)
	}

	// Saving a valid list recovers cleanly out of fail-closed mode.
	recovered, err := corruptStore.Save([]CuaBlockedAppEntry{})
	if err != nil {
		t.Fatalf("recovery Save failed: %v", err)
	}
	if recovered.FailClosed || corruptStore.IsFailClosed() {
		t.Fatal("valid Save should clear fail-closed state")
	}
}

func TestCuaBlockedAppsCrossOSMatching(t *testing.T) {
	store := NewCuaBlockedAppsStore("")
	if _, err := store.Save([]CuaBlockedAppEntry{
		{Label: "1Password", MatchKind: CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: CuaBlockedSourcePreset},
		{Label: "Bitwarden", MatchKind: CuaMatchKindProcessName, Pattern: "Bitwarden.exe", Source: CuaBlockedSourcePreset},
		{Label: "Windows Security", MatchKind: CuaMatchKindAUMID, Pattern: "Microsoft.SecHealthUI_8wekyb3d8bbwe!SecHealthUI", Source: CuaBlockedSourceCustom},
		{Label: "KeePassXC", MatchKind: CuaMatchKindWMClass, Pattern: "keepassxc", Source: CuaBlockedSourcePicker},
		{Label: "Notes", MatchKind: CuaMatchKindProcessName, Pattern: "note", Source: CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	cases := []struct {
		name        string
		id          CuaAppIdentity
		wantBlocked bool
		wantLabel   string
	}{
		{
			name:        "macOS system protected baseline",
			id:          CuaAppIdentity{BundleID: "COM.APPLE.KEYCHAINACCESS", AppName: "Keychain Access"},
			wantBlocked: true,
			wantLabel:   "Keychain Access",
		},
		{
			name:        "macOS bundle id case-insensitive",
			id:          CuaAppIdentity{BundleID: "COM.1PASSWORD.1PASSWORD", AppName: "1Password"},
			wantBlocked: true,
			wantLabel:   "1Password",
		},
		{
			name:        "Windows ExeBase without .exe suffix",
			id:          CuaAppIdentity{ExeBase: "bitwarden"},
			wantBlocked: true,
			wantLabel:   "Bitwarden",
		},
		{
			name:        "Windows HostedExeBase",
			id:          CuaAppIdentity{ExeBase: "ApplicationFrameHost.exe", HostedExeBase: "BITWARDEN.EXE"},
			wantBlocked: true,
			wantLabel:   "Bitwarden",
		},
		{
			name:        "Windows HostedAUMID",
			id:          CuaAppIdentity{ExeBase: "ApplicationFrameHost.exe", HostedAUMID: "microsoft.sechealthui_8wekyb3d8bbwe!sechealthui"},
			wantBlocked: true,
			wantLabel:   "Windows Security",
		},
		{
			name:        "Linux reverse-DNS WM_CLASS segment match",
			id:          CuaAppIdentity{WMClass: "org.keepassxc.KeePassXC", AppName: "KeePassXC"},
			wantBlocked: true,
			wantLabel:   "KeePassXC",
		},
		{
			name:        "No loose substring false positive",
			id:          CuaAppIdentity{AppName: "OneNote", ExeBase: "ONENOTE.EXE", ProcessName: "OneNote"},
			wantBlocked: false,
		},
		{
			name:        "Unblocked Safari",
			id:          CuaAppIdentity{BundleID: "com.apple.Safari", AppName: "Safari"},
			wantBlocked: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotBlocked, gotLabel, _, _ := store.MatchIdentity(tc.id)
			if gotBlocked != tc.wantBlocked {
				t.Fatalf("MatchIdentity(%+v) blocked=%v, want %v", tc.id, gotBlocked, tc.wantBlocked)
			}
			if tc.wantLabel != "" && gotLabel != tc.wantLabel {
				t.Fatalf("MatchIdentity(%+v) label=%q, want %q", tc.id, gotLabel, tc.wantLabel)
			}
		})
	}
}

func TestReviewerBlockedAppOverridesAllowGrantsAndNeverPrompts(t *testing.T) {
	store := NewCuaBlockedAppsStore("")
	if _, err := store.Save([]CuaBlockedAppEntry{
		{ID: "preset-1pw", Label: "1Password", MatchKind: CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: CuaBlockedSourcePreset},
		{ID: "win-bw", Label: "Bitwarden", MatchKind: CuaMatchKindProcessName, Pattern: "bitwarden.exe", Source: CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	requester := newFakeRequester()
	reviewer := &Reviewer{
		Requester: requester,
		// Simulate an existing "always"/task allow grant for 1Password.
		ApprovedComputerApps: map[string]bool{
			"com.1password.1password": true,
			"com.apple.safari":        true,
		},
		BlockedComputerApps: store,
		ResolveComputerTarget: func(_ context.Context, _ string, input string) *Desktop {
			switch input {
			case `{"pid":10}`:
				return &Desktop{BundleID: "com.1password.1password", App: "1Password"}
			case `{"pid":20}`:
				return &Desktop{BundleID: "com.apple.Safari", App: "Safari"}
			case `{"pid":30}`:
				return &Desktop{ExeBase: "Bitwarden.exe", App: "Bitwarden", SkipPerAppGate: true}
			case `{"pid":40}`:
				return &Desktop{ExeBase: "Notepad.exe", App: "Notepad", SkipPerAppGate: true}
			default:
				return nil
			}
		},
	}

	// 1. User-blocked macOS app overrides ApprovedComputerApps and never invokes Requester.
	v := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__click", Input: `{"pid":10}`}})
	if v.Decision != Deny || v.Code != CodeCuaAppBlockedByUser {
		t.Fatalf("blocked app verdict = %+v, want Deny/%s", v, CodeCuaAppBlockedByUser)
	}
	if !strings.Contains(v.Message, `You blocked "1Password" from assistant access`) {
		t.Fatalf("unexpected denial message: %q", v.Message)
	}
	if len(requester.requests) != 0 {
		t.Fatalf("blocked app must NEVER prompt TeamHub/user, got %d requests", len(requester.requests))
	}

	// 2. Approved unblocked macOS app still succeeds without prompting.
	vAllow := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__click", Input: `{"pid":20}`}})
	if vAllow.Decision != Allow {
		t.Fatalf("unblocked approved Safari verdict = %+v, want Allow", vAllow)
	}

	// 3. Windows blocked app (SkipPerAppGate=true) still hard-denies even for read-only tool.
	vWinBlocked := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__get_window_state", Input: `{"pid":30}`}})
	if vWinBlocked.Decision != Deny || vWinBlocked.Code != CodeCuaAppBlockedByUser {
		t.Fatalf("Windows blocked read verdict = %+v, want Deny/%s", vWinBlocked, CodeCuaAppBlockedByUser)
	}

	// 4. Windows unblocked app (SkipPerAppGate=true) preserves normal read-only allow.
	vWinAllowed := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__get_window_state", Input: `{"pid":40}`}})
	if vWinAllowed.Decision != Allow {
		t.Fatalf("Windows unblocked read verdict = %+v, want Allow", vWinAllowed)
	}

	// 5. Corrupted fail-closed store denies even approved unblocked Safari without prompting.
	corruptDir := filepath.Join(t.TempDir(), "corrupt-state")
	if err := os.MkdirAll(corruptDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(corruptDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corruptDir, CuaBlockedAppsFileName), []byte("{corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	reviewer.BlockedComputerApps = NewCuaBlockedAppsStore(corruptDir)
	vFailClosed := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__click", Input: `{"pid":20}`}})
	if vFailClosed.Decision != Deny || vFailClosed.Code != CodeCuaAppBlockedByUser {
		t.Fatalf("fail-closed store verdict = %+v, want Deny/%s", vFailClosed, CodeCuaAppBlockedByUser)
	}
	if len(requester.requests) != 0 {
		t.Fatalf("fail-closed store must NEVER prompt TeamHub/user, got %d requests", len(requester.requests))
	}
}

func TestCuaBlockedAppsStoreMatchesLinuxDottedWMClassAndATSPI(t *testing.T) {
	store := NewCuaBlockedAppsStore("")
	if _, err := store.Save([]CuaBlockedAppEntry{
		{ID: "picker-ff", Label: "Firefox", MatchKind: CuaMatchKindWMClass, Pattern: "Navigator.firefox", Source: CuaBlockedSourcePicker},
		{ID: "picker-kp", Label: "KeePassXC", MatchKind: CuaMatchKindWMClass, Pattern: "org.keepassxc.KeePassXC", Source: CuaBlockedSourcePicker},
		{ID: "custom-bitwarden", Label: "Bitwarden", MatchKind: CuaMatchKindProcessName, Pattern: "Bitwarden", Source: CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	cases := []struct {
		name string
		id   CuaAppIdentity
		want bool
	}{
		{name: "exact wmctrl firefox", id: CuaAppIdentity{WMClass: "Navigator.firefox"}, want: true},
		{name: "case-insensitive firefox wm_class", id: CuaAppIdentity{WMClass: "navigator.Firefox"}, want: true},
		{name: "short AT-SPI Firefox matches Navigator.firefox", id: CuaAppIdentity{AppName: "Firefox", ProcessName: "Firefox"}, want: true},
		{name: "exact reverse-DNS KeePassXC", id: CuaAppIdentity{WMClass: "org.keepassxc.KeePassXC"}, want: true},
		{name: "short AT-SPI KeePassXC matches org.keepassxc.KeePassXC", id: CuaAppIdentity{AppName: "KeePassXC", ProcessName: "KeePassXC"}, want: true},
		{name: "2-segment X11 WM_CLASS matches reverse-DNS picker rule", id: CuaAppIdentity{WMClass: "keepassxc.KeePassXC", AppName: "KeePassXC"}, want: true},
		{name: "manual process_name matches dotted Linux WM_CLASS", id: CuaAppIdentity{WMClass: "bitwarden.Bitwarden"}, want: true},
		{name: "negative: org.keepassxc.KeePassXC must NOT match org.gnome.Terminal", id: CuaAppIdentity{WMClass: "org.gnome.Terminal", AppName: "Terminal", ProcessName: "gnome-terminal"}, want: false},
		{name: "negative: generic prefix org must NOT match", id: CuaAppIdentity{AppName: "org", ProcessName: "org"}, want: false},
		{name: "negative: generic instance Navigator must NOT match", id: CuaAppIdentity{AppName: "Navigator", ProcessName: "Navigator"}, want: false},
		{name: "negative: Navigator.chromium must NOT match Navigator.firefox", id: CuaAppIdentity{WMClass: "Navigator.chromium", AppName: "Chromium"}, want: false},
		{name: "negative: distinct reverse-DNS vendor prefix must NOT match", id: CuaAppIdentity{WMClass: "com.other.KeePassXC", AppName: "OtherVault"}, want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, _, _, _ := store.MatchIdentity(tc.id)
			if got != tc.want {
				t.Fatalf("MatchIdentity(%+v) = %v, want %v", tc.id, got, tc.want)
			}
		})
	}
}

func TestCuaBlockedAppsStoreConcurrentSaveStressMatchesDisk(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	store := NewCuaBlockedAppsStore(dir)

	baseTime := time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)
	var tick atomic.Int64
	store.SetNow(func() time.Time {
		return baseTime.Add(time.Duration(tick.Add(1)) * time.Second)
	})

	var onChangeCount atomic.Int64
	store.SetOnChange(func() {
		onChangeCount.Add(1)
	})

	const (
		workers = 24
		rounds  = 40
	)

	for round := 0; round < rounds; round++ {
		start := make(chan struct{})
		errCh := make(chan error, workers)
		var wg sync.WaitGroup
		for worker := 0; worker < workers; worker++ {
			wg.Add(1)
			go func(r, w int) {
				defer wg.Done()
				<-start
				pattern := fmt.Sprintf("app-%d-%d.exe", r, w)
				entry := CuaBlockedAppEntry{
					ID:        fmt.Sprintf("id-%d-%d", r, w),
					Label:     fmt.Sprintf("App %d-%d", r, w),
					MatchKind: CuaMatchKindProcessName,
					Pattern:   pattern,
					Source:    CuaBlockedSourceCustom,
				}
				snap, err := store.Save([]CuaBlockedAppEntry{entry})
				if err != nil {
					errCh <- fmt.Errorf("round=%d worker=%d save failed: %w", r, w, err)
					return
				}
				if snap.FailClosed || len(snap.Entries) != 1 || snap.Entries[0].Pattern != pattern {
					errCh <- fmt.Errorf("round=%d worker=%d unexpected save snapshot: %+v", r, w, snap)
				}
			}(round, worker)
		}
		close(start)
		wg.Wait()
		close(errCh)

		for err := range errCh {
			t.Fatal(err)
		}

		memSnap := store.Snapshot()
		reloaded := NewCuaBlockedAppsStore(dir)
		diskSnap := reloaded.Snapshot()
		if memSnap.FailClosed || diskSnap.FailClosed {
			t.Fatalf("round=%d unexpected fail-closed state: mem=%+v disk=%+v", round, memSnap, diskSnap)
		}
		if !reflect.DeepEqual(memSnap, diskSnap) {
			t.Fatalf("round=%d memory-vs-disk split: mem=%+v disk=%+v", round, memSnap, diskSnap)
		}
		expectedPrefix := fmt.Sprintf("app-%d-", round)
		if len(memSnap.Entries) != 1 || !strings.HasPrefix(memSnap.Entries[0].Pattern, expectedPrefix) {
			t.Fatalf("round=%d unexpected entries: %+v", round, memSnap.Entries)
		}
	}

	if got := onChangeCount.Load(); got != workers*rounds {
		t.Fatalf("onChangeCount = %d, want %d", got, workers*rounds)
	}

	finalMem := store.Snapshot()
	finalReloaded := NewCuaBlockedAppsStore(dir)
	finalDisk := finalReloaded.Snapshot()
	if !reflect.DeepEqual(finalMem, finalDisk) {
		t.Fatalf("final memory-vs-disk split: mem=%+v disk=%+v", finalMem, finalDisk)
	}
	finalPattern := finalMem.Entries[0].Pattern
	if matched, _, fc, _ := store.MatchIdentity(CuaAppIdentity{ExeBase: finalPattern}); !matched || fc {
		t.Fatalf("live store MatchIdentity(%q) = (matched=%v, failClosed=%v), want (true, false)", finalPattern, matched, fc)
	}
	if matched, _, fc, _ := finalReloaded.MatchIdentity(CuaAppIdentity{ExeBase: finalPattern}); !matched || fc {
		t.Fatalf("reloaded store MatchIdentity(%q) = (matched=%v, failClosed=%v), want (true, false)", finalPattern, matched, fc)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(filepath.Join(dir, CuaBlockedAppsFileName))
		if err != nil {
			t.Fatalf("stat persisted file: %v", err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("persisted file mode = %#o, want 0600", info.Mode().Perm())
		}
	}
}

func TestCuaBlockedAppsStoreConcurrentSaveAndReaders(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	store := NewCuaBlockedAppsStore(dir)

	baseTime := time.Date(2026, 12, 28, 1, 0, 0, 0, time.UTC)
	var tick atomic.Int64
	store.SetNow(func() time.Time {
		return baseTime.Add(time.Duration(tick.Add(1)) * time.Second)
	})

	if _, err := store.Save([]CuaBlockedAppEntry{
		{
			ID:        "seed-0",
			Label:     "Seed",
			MatchKind: CuaMatchKindProcessName,
			Pattern:   "seed-0.exe",
			Source:    CuaBlockedSourceCustom,
		},
	}); err != nil {
		t.Fatalf("seed Save: %v", err)
	}

	const (
		writerCount      = 6
		savesPerWriter   = 15
		memReaderCount   = 6
		storeReloaderCnt = 2
		diskReloaderCnt  = 2
	)

	stopReaders := make(chan struct{})
	errCh := make(chan error, writerCount+memReaderCount+storeReloaderCnt+diskReloaderCnt)
	var (
		writersWG sync.WaitGroup
		readersWG sync.WaitGroup
	)

	isValidSnap := func(snap CuaBlockedAppsSnapshot) bool {
		if snap.FailClosed || snap.FailClosedReason != "" || len(snap.Entries) != 1 {
			return false
		}
		p := snap.Entries[0].Pattern
		return p == "seed-0.exe" || strings.HasPrefix(p, "concurrent-")
	}

	for r := 0; r < memReaderCount; r++ {
		readersWG.Add(1)
		go func(id int) {
			defer readersWG.Done()
			for {
				select {
				case <-stopReaders:
					return
				default:
				}
				snap := store.Snapshot()
				if !isValidSnap(snap) {
					errCh <- fmt.Errorf("mem-reader-%d saw invalid snapshot: %+v", id, snap)
					return
				}
				if store.IsFailClosed() {
					errCh <- fmt.Errorf("mem-reader-%d saw IsFailClosed=true", id)
					return
				}
				if !store.HasRulesOrFailClosed() {
					errCh <- fmt.Errorf("mem-reader-%d saw HasRulesOrFailClosed=false", id)
					return
				}
				if store.FilePath() == "" {
					errCh <- fmt.Errorf("mem-reader-%d saw empty FilePath", id)
					return
				}
				if _, _, fc, _ := store.MatchIdentity(CuaAppIdentity{ExeBase: snap.Entries[0].Pattern}); fc {
					errCh <- fmt.Errorf("mem-reader-%d saw failClosed in MatchIdentity", id)
					return
				}
				if _, _, fc, _ := store.MatchDesktop(&Desktop{ExeBase: "concurrent-0-0.exe", App: "App"}); fc {
					errCh <- fmt.Errorf("mem-reader-%d saw failClosed in MatchDesktop", id)
					return
				}
			}
		}(r)
	}

	for r := 0; r < storeReloaderCnt; r++ {
		readersWG.Add(1)
		go func(id int) {
			defer readersWG.Done()
			for {
				select {
				case <-stopReaders:
					return
				default:
				}
				store.Load()
				snap := store.Snapshot()
				if !isValidSnap(snap) {
					errCh <- fmt.Errorf("store-reloader-%d saw invalid snapshot: %+v", id, snap)
					return
				}
				runtime.Gosched()
			}
		}(r)
	}

	for r := 0; r < diskReloaderCnt; r++ {
		readersWG.Add(1)
		go func(id int) {
			defer readersWG.Done()
			for {
				select {
				case <-stopReaders:
					return
				default:
				}
				snap := NewCuaBlockedAppsStore(dir).Snapshot()
				if !isValidSnap(snap) {
					errCh <- fmt.Errorf("fresh-disk-reloader-%d saw invalid snapshot: %+v", id, snap)
					return
				}
				runtime.Gosched()
			}
		}(r)
	}

	for w := 0; w < writerCount; w++ {
		writersWG.Add(1)
		go func(worker int) {
			defer writersWG.Done()
			for i := 0; i < savesPerWriter; i++ {
				pattern := fmt.Sprintf("concurrent-%d-%d.exe", worker, i)
				if _, err := store.Save([]CuaBlockedAppEntry{
					{
						ID:        fmt.Sprintf("cid-%d-%d", worker, i),
						Label:     fmt.Sprintf("Concurrent %d-%d", worker, i),
						MatchKind: CuaMatchKindProcessName,
						Pattern:   pattern,
						Source:    CuaBlockedSourceCustom,
					},
				}); err != nil {
					errCh <- fmt.Errorf("writer-%d iter=%d Save failed: %w", worker, i, err)
					return
				}
			}
		}(w)
	}

	writersWG.Wait()
	close(stopReaders)
	readersWG.Wait()
	close(errCh)

	for err := range errCh {
		t.Fatal(err)
	}

	memSnap := store.Snapshot()
	diskSnap := NewCuaBlockedAppsStore(dir).Snapshot()
	if !reflect.DeepEqual(memSnap, diskSnap) {
		t.Fatalf("final memory-vs-disk mismatch after concurrent reads/writes: mem=%+v disk=%+v", memSnap, diskSnap)
	}
}

func TestCuaBlockedAppsStoreSerializedOutOfOrderAndWriteFailure(t *testing.T) {
	t.Run("serializes overlapping saves and keeps hot reads non-blocking", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "state")
		store := NewCuaBlockedAppsStore(dir)

		baseTime := time.Date(2026, 12, 28, 2, 0, 0, 0, time.UTC)
		var tick atomic.Int64
		store.SetNow(func() time.Time {
			return baseTime.Add(time.Duration(tick.Add(1)) * time.Second)
		})

		if _, err := store.Save([]CuaBlockedAppEntry{
			{ID: "init", Label: "Initial", MatchKind: CuaMatchKindProcessName, Pattern: "initial.exe", Source: CuaBlockedSourceCustom},
		}); err != nil {
			t.Fatalf("seed Save: %v", err)
		}

		writer1InWrite := make(chan struct{})
		releaseWriter1 := make(chan struct{})
		var (
			writeCalls   atomic.Int32
			activeWrites atomic.Int32
			maxActive    atomic.Int32
			orderMu      sync.Mutex
			lastWritten  = "initial.exe"
			writeOrder   []string
		)

		store.mu.Lock()
		store.writeFile = func(path string, data []byte, exclusive bool) error {
			cur := activeWrites.Add(1)
			for {
				prev := maxActive.Load()
				if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer activeWrites.Add(-1)

			var parsed CuaBlockedAppsFile
			if err := json.Unmarshal(data, &parsed); err != nil {
				return err
			}
			pattern := ""
			if len(parsed.Entries) > 0 {
				pattern = parsed.Entries[0].Pattern
			}
			callNum := writeCalls.Add(1)
			if callNum == 1 {
				close(writer1InWrite)
				<-releaseWriter1
			}

			// Every writer entering writeFile must observe the exact previous
			// writer's committed in-memory snapshot (no overlapping write or
			// skipped memory swap).
			orderMu.Lock()
			expectedPrev := lastWritten
			orderMu.Unlock()
			beforeMem := store.Snapshot()
			if len(beforeMem.Entries) != 1 || beforeMem.Entries[0].Pattern != expectedPrev {
				return fmt.Errorf("write #%d (%q) saw stale memory %+v, want %q", callNum, pattern, beforeMem.Entries, expectedPrev)
			}

			if err := privatefs.WriteFile(path, data, exclusive); err != nil {
				return err
			}
			orderMu.Lock()
			lastWritten = pattern
			writeOrder = append(writeOrder, pattern)
			orderMu.Unlock()
			return nil
		}
		store.mu.Unlock()

		const totalWriters = 8
		start := make(chan struct{})
		errCh := make(chan error, totalWriters)
		var wg sync.WaitGroup
		for i := 0; i < totalWriters; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, err := store.Save([]CuaBlockedAppEntry{
					{
						ID:        fmt.Sprintf("w-%d", idx),
						Label:     fmt.Sprintf("Writer %d", idx),
						MatchKind: CuaMatchKindProcessName,
						Pattern:   fmt.Sprintf("writer-%d.exe", idx),
						Source:    CuaBlockedSourceCustom,
					},
				})
				if err != nil {
					errCh <- err
				}
			}(i)
		}
		close(start)

		select {
		case <-writer1InWrite:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for first writer to enter writeFile")
		}

		// Deterministic mutual-exclusion proof: saveMu is held across writeFile,
		// so no sibling Save/Load/SetStateDir can enter concurrently.
		if store.saveMu.TryLock() {
			store.saveMu.Unlock()
			t.Fatal("saveMu was unlocked while writeFile was in flight")
		}
		if got := writeCalls.Load(); got != 1 {
			t.Fatalf("concurrent writer entered writeFile while first writer was blocked: calls=%d", got)
		}

		// Hot read paths must not block while saveMu is held during disk I/O.
		hotReadDone := make(chan CuaBlockedAppsSnapshot, 1)
		go func() {
			matched, _, fc, _ := store.MatchIdentity(CuaAppIdentity{ExeBase: "initial.exe"})
			if !matched || fc || !store.HasRulesOrFailClosed() || store.IsFailClosed() || store.FilePath() == "" {
				hotReadDone <- CuaBlockedAppsSnapshot{FailClosed: true}
				return
			}
			hotReadDone <- store.Snapshot()
		}()
		select {
		case hotSnap := <-hotReadDone:
			if hotSnap.FailClosed || len(hotSnap.Entries) != 1 || hotSnap.Entries[0].Pattern != "initial.exe" {
				t.Fatalf("unexpected hot read snapshot while Save in flight: %+v", hotSnap)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("hot read paths blocked on in-flight disk Save")
		}

		close(releaseWriter1)
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatalf("concurrent Save failed: %v", err)
		}

		if got := maxActive.Load(); got != 1 {
			t.Fatalf("max concurrent writeFile calls = %d, want 1", got)
		}
		if len(writeOrder) != totalWriters {
			t.Fatalf("writeOrder len = %d, want %d (%v)", len(writeOrder), totalWriters, writeOrder)
		}

		memSnap := store.Snapshot()
		diskSnap := NewCuaBlockedAppsStore(dir).Snapshot()
		if !reflect.DeepEqual(memSnap, diskSnap) {
			t.Fatalf("memory-vs-disk divergence after overlapping saves: mem=%+v disk=%+v", memSnap, diskSnap)
		}
		wantFinal := writeOrder[len(writeOrder)-1]
		if len(memSnap.Entries) != 1 || memSnap.Entries[0].Pattern != wantFinal {
			t.Fatalf("final entries = %+v, want [%s]", memSnap.Entries, wantFinal)
		}
	})

	t.Run("onChange runs outside saveMu and permits re-entrant Load", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "state")
		store := NewCuaBlockedAppsStore(dir)

		var onChangeCalls atomic.Int32
		store.SetOnChange(func() {
			onChangeCalls.Add(1)
			_ = store.Snapshot()
			store.Load()
		})

		done := make(chan error, 1)
		go func() {
			_, err := store.Save([]CuaBlockedAppEntry{
				{ID: "re", Label: "Reentrant", MatchKind: CuaMatchKindProcessName, Pattern: "reentrant.exe", Source: CuaBlockedSourceCustom},
			})
			done <- err
		}()

		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("Save with re-entrant onChange failed: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("deadlock: onChange was invoked while holding saveMu")
		}

		if got := onChangeCalls.Load(); got != 1 {
			t.Fatalf("onChangeCalls = %d, want 1", got)
		}
		memSnap := store.Snapshot()
		diskSnap := NewCuaBlockedAppsStore(dir).Snapshot()
		if !reflect.DeepEqual(memSnap, diskSnap) || len(memSnap.Entries) != 1 || memSnap.Entries[0].Pattern != "reentrant.exe" {
			t.Fatalf("unexpected state after re-entrant onChange: mem=%+v disk=%+v", memSnap, diskSnap)
		}
	})

	t.Run("injected write failure preserves healthy memory and disk state", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "state")
		store := NewCuaBlockedAppsStore(dir)
		t1 := time.Date(2026, 12, 28, 3, 0, 0, 0, time.UTC)
		t2 := t1.Add(time.Minute)
		store.SetNow(func() time.Time { return t1 })

		initialSnap, err := store.Save([]CuaBlockedAppEntry{
			{ID: "init", Label: "Initial", MatchKind: CuaMatchKindProcessName, Pattern: "initial.exe", Source: CuaBlockedSourceCustom},
		})
		if err != nil {
			t.Fatalf("seed Save: %v", err)
		}

		var onChangeCalls atomic.Int32
		store.SetOnChange(func() { onChangeCalls.Add(1) })
		store.SetNow(func() time.Time { return t2 })

		sentinelErr := errors.New("simulated NTFS access denied")
		store.mu.Lock()
		store.writeFile = func(string, []byte, bool) error {
			return sentinelErr
		}
		store.mu.Unlock()

		_, saveErr := store.Save([]CuaBlockedAppEntry{
			{ID: "fail", Label: "Failed", MatchKind: CuaMatchKindProcessName, Pattern: "failed.exe", Source: CuaBlockedSourceCustom},
		})
		if !errors.Is(saveErr, sentinelErr) {
			t.Fatalf("Save error = %v, want %v", saveErr, sentinelErr)
		}
		if got := onChangeCalls.Load(); got != 0 {
			t.Fatalf("onChange should not fire on failed Save, got %d", got)
		}

		memSnap := store.Snapshot()
		diskSnap := NewCuaBlockedAppsStore(dir).Snapshot()
		if !reflect.DeepEqual(memSnap, initialSnap) || !reflect.DeepEqual(diskSnap, initialSnap) {
			t.Fatalf("failed Save mutated state: initial=%+v mem=%+v disk=%+v", initialSnap, memSnap, diskSnap)
		}
	})

	t.Run("injected write failure preserves fail-closed state until recovery succeeds", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "corrupt-state")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, CuaBlockedAppsFileName), []byte("{corrupt"), 0o600); err != nil {
			t.Fatal(err)
		}

		store := NewCuaBlockedAppsStore(dir)
		if !store.IsFailClosed() || store.Snapshot().FailClosedReason != "store_corrupted" {
			t.Fatalf("expected fail-closed store_corrupted, got %+v", store.Snapshot())
		}

		var onChangeCalls atomic.Int32
		store.SetOnChange(func() { onChangeCalls.Add(1) })

		sentinelErr := errors.New("simulated transient write failure")
		var attempts atomic.Int32
		store.mu.Lock()
		store.writeFile = func(path string, data []byte, exclusive bool) error {
			if attempts.Add(1) == 1 {
				return sentinelErr
			}
			return privatefs.WriteFile(path, data, exclusive)
		}
		store.mu.Unlock()

		if _, err := store.Save([]CuaBlockedAppEntry{
			{ID: "rec", Label: "Recovered", MatchKind: CuaMatchKindProcessName, Pattern: "recovered.exe", Source: CuaBlockedSourceCustom},
		}); !errors.Is(err, sentinelErr) {
			t.Fatalf("first recovery Save err = %v, want %v", err, sentinelErr)
		}
		if !store.IsFailClosed() || store.Snapshot().FailClosedReason != "store_corrupted" {
			t.Fatalf("failed recovery Save must preserve fail-closed state, got %+v", store.Snapshot())
		}
		if got := onChangeCalls.Load(); got != 0 {
			t.Fatalf("onChange fired on failed recovery Save: %d", got)
		}

		recoveredSnap, err := store.Save([]CuaBlockedAppEntry{
			{ID: "rec", Label: "Recovered", MatchKind: CuaMatchKindProcessName, Pattern: "recovered.exe", Source: CuaBlockedSourceCustom},
		})
		if err != nil {
			t.Fatalf("second recovery Save failed: %v", err)
		}
		if recoveredSnap.FailClosed || store.IsFailClosed() {
			t.Fatalf("successful recovery Save should clear fail-closed state: %+v", recoveredSnap)
		}
		if got := onChangeCalls.Load(); got != 1 {
			t.Fatalf("onChangeCalls = %d, want 1", got)
		}
		if diskSnap := NewCuaBlockedAppsStore(dir).Snapshot(); !reflect.DeepEqual(store.Snapshot(), diskSnap) {
			t.Fatalf("recovered store diverged from disk: mem=%+v disk=%+v", store.Snapshot(), diskSnap)
		}
	})

	t.Run("real privatefs write failure leaves prior in-memory rules intact", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "state")
		store := NewCuaBlockedAppsStore(dir)
		initialSnap, err := store.Save([]CuaBlockedAppEntry{
			{ID: "init", Label: "Initial", MatchKind: CuaMatchKindProcessName, Pattern: "initial.exe", Source: CuaBlockedSourceCustom},
		})
		if err != nil {
			t.Fatalf("seed Save: %v", err)
		}

		var onChangeCalls atomic.Int32
		store.SetOnChange(func() { onChangeCalls.Add(1) })

		filePath := filepath.Join(dir, CuaBlockedAppsFileName)
		if err := os.Remove(filePath); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(filePath, 0o700); err != nil {
			t.Fatal(err)
		}

		if _, err := store.Save([]CuaBlockedAppEntry{
			{ID: "next", Label: "Next", MatchKind: CuaMatchKindProcessName, Pattern: "next.exe", Source: CuaBlockedSourceCustom},
		}); err == nil {
			t.Fatal("expected real privatefs.WriteFile error when target is a directory")
		}
		if got := onChangeCalls.Load(); got != 0 {
			t.Fatalf("onChange should not fire on real write failure, got %d", got)
		}
		if memSnap := store.Snapshot(); !reflect.DeepEqual(memSnap, initialSnap) {
			t.Fatalf("real write failure mutated in-memory state: got=%+v want=%+v", memSnap, initialSnap)
		}
	})

	t.Run("mixed concurrent succeeding and failing saves stay coherent with disk", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "state")
		store := NewCuaBlockedAppsStore(dir)
		baseTime := time.Date(2026, 12, 28, 4, 0, 0, 0, time.UTC)
		var tick atomic.Int64
		store.SetNow(func() time.Time {
			return baseTime.Add(time.Duration(tick.Add(1)) * time.Second)
		})

		if _, err := store.Save([]CuaBlockedAppEntry{
			{ID: "seed", Label: "Seed", MatchKind: CuaMatchKindProcessName, Pattern: "seed.exe", Source: CuaBlockedSourceCustom},
		}); err != nil {
			t.Fatalf("seed Save: %v", err)
		}

		var onChangeCalls atomic.Int32
		store.SetOnChange(func() { onChangeCalls.Add(1) })

		sentinelErr := errors.New("injected transient write error")
		var writeAttempt atomic.Int32
		store.mu.Lock()
		store.writeFile = func(path string, data []byte, exclusive bool) error {
			if writeAttempt.Add(1)%2 == 0 {
				return sentinelErr
			}
			return privatefs.WriteFile(path, data, exclusive)
		}
		store.mu.Unlock()

		const (
			workers        = 16
			savesPerWorker = 4
		)
		var (
			wg           sync.WaitGroup
			successCount atomic.Int32
			failCount    atomic.Int32
		)
		start := make(chan struct{})
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func(worker int) {
				defer wg.Done()
				<-start
				for i := 0; i < savesPerWorker; i++ {
					_, err := store.Save([]CuaBlockedAppEntry{
						{
							ID:        fmt.Sprintf("mix-%d-%d", worker, i),
							Label:     fmt.Sprintf("Mix %d-%d", worker, i),
							MatchKind: CuaMatchKindProcessName,
							Pattern:   fmt.Sprintf("mix-%d-%d.exe", worker, i),
							Source:    CuaBlockedSourceCustom,
						},
					})
					if err != nil {
						if !errors.Is(err, sentinelErr) {
							t.Errorf("unexpected save error: %v", err)
						}
						failCount.Add(1)
					} else {
						successCount.Add(1)
					}
				}
			}(w)
		}
		close(start)
		wg.Wait()

		const expectedHalf = (workers * savesPerWorker) / 2
		if successCount.Load() != expectedHalf || failCount.Load() != expectedHalf {
			t.Fatalf("success=%d fail=%d, want %d each", successCount.Load(), failCount.Load(), expectedHalf)
		}
		if got := onChangeCalls.Load(); got != expectedHalf {
			t.Fatalf("onChangeCalls = %d, want %d", got, expectedHalf)
		}
		memSnap := store.Snapshot()
		diskSnap := NewCuaBlockedAppsStore(dir).Snapshot()
		if memSnap.FailClosed || diskSnap.FailClosed {
			t.Fatalf("unexpected fail-closed after mixed saves: mem=%+v disk=%+v", memSnap, diskSnap)
		}
		if !reflect.DeepEqual(memSnap, diskSnap) {
			t.Fatalf("memory-vs-disk divergence after mixed concurrent saves: mem=%+v disk=%+v", memSnap, diskSnap)
		}
	})
}

func TestCuaBlockedAppsStoreRejectsOversizedEncodedPayloadBeforePersist(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	store := NewCuaBlockedAppsStore(dir)
	t1 := time.Date(2026, 12, 28, 5, 0, 0, 0, time.UTC)
	store.SetNow(func() time.Time { return t1 })

	initialSnap, err := store.Save([]CuaBlockedAppEntry{
		{ID: "init", Label: "Initial", MatchKind: CuaMatchKindProcessName, Pattern: "initial.exe", Source: CuaBlockedSourceCustom},
	})
	if err != nil {
		t.Fatalf("seed Save: %v", err)
	}

	var onChangeCalls atomic.Int32
	store.SetOnChange(func() { onChangeCalls.Add(1) })
	store.SetNow(func() time.Time { return t1.Add(time.Minute) })

	// Construct 200 individually valid entries at max rune lengths using
	// 3-byte UTF-8 letter runes (via ASCII rune literal) whose indented JSON
	// exceeds maxCuaBlockedAppsFileBytes (256 KiB).
	threeByteLetter := string(rune(0x3042))
	oversized := make([]CuaBlockedAppEntry, MaxCuaBlockedAppEntries)
	for i := range oversized {
		idPrefix := fmt.Sprintf("id-%03d-", i)
		labelPrefix := fmt.Sprintf("Label %03d ", i)
		patternPrefix := fmt.Sprintf("app-%03d-", i)
		oversized[i] = CuaBlockedAppEntry{
			ID:        idPrefix + strings.Repeat(threeByteLetter, MaxCuaBlockedAppIDLen-len(idPrefix)),
			Label:     labelPrefix + strings.Repeat(threeByteLetter, MaxCuaBlockedAppLabelLen-len(labelPrefix)),
			MatchKind: CuaMatchKindProcessName,
			Pattern:   patternPrefix + strings.Repeat(threeByteLetter, MaxCuaBlockedAppPatternLen-len(patternPrefix)),
			Source:    CuaBlockedSourceImportedPrivacyShield,
		}
	}
	normalized, err := ValidateAndNormalizeCuaBlockedAppEntries(oversized)
	if err != nil {
		t.Fatalf("expected 200 max-length entries to pass field validation, got %v", err)
	}
	encodedProbe, err := json.MarshalIndent(CuaBlockedAppsFile{
		Version:   CuaBlockedAppsSchemaVersion,
		UpdatedAt: t1.Add(time.Minute).UTC().Format(time.RFC3339),
		Entries:   normalized,
	}, "", "  ")
	if err != nil {
		t.Fatalf("marshal probe: %v", err)
	}
	encodedProbe = append(encodedProbe, '\n')
	if len(encodedProbe) <= maxCuaBlockedAppsFileBytes {
		t.Fatalf("test fixture encoded size = %d, want > %d", len(encodedProbe), maxCuaBlockedAppsFileBytes)
	}

	_, saveErr := store.Save(oversized)
	var cuaErr *CuaBlockedAppsError
	if !errors.As(saveErr, &cuaErr) || cuaErr.Code != "INVALID_REQUEST" {
		t.Fatalf("oversized Save err = %v, want *CuaBlockedAppsError(INVALID_REQUEST)", saveErr)
	}
	if got := onChangeCalls.Load(); got != 0 {
		t.Fatalf("onChange should not fire on oversized Save rejection, got %d", got)
	}
	if memSnap := store.Snapshot(); !reflect.DeepEqual(memSnap, initialSnap) {
		t.Fatalf("oversized Save mutated in-memory state: got=%+v want=%+v", memSnap, initialSnap)
	}
	reloaded := NewCuaBlockedAppsStore(dir)
	if reloaded.IsFailClosed() {
		t.Fatalf("oversized Save corrupted disk into fail-closed state: %+v", reloaded.Snapshot())
	}
	if diskSnap := reloaded.Snapshot(); !reflect.DeepEqual(diskSnap, initialSnap) {
		t.Fatalf("oversized Save mutated disk state: got=%+v want=%+v", diskSnap, initialSnap)
	}

	// Memory-only store enforces the exact same byte ceiling.
	memOnly := NewCuaBlockedAppsStore("")
	if _, err := memOnly.Save(oversized); !errors.As(err, &cuaErr) || cuaErr.Code != "INVALID_REQUEST" {
		t.Fatalf("memory-only oversized Save err = %v, want INVALID_REQUEST", err)
	}

	// Compact 200-entry payload well within 256 KiB still saves and reloads cleanly.
	compact := make([]CuaBlockedAppEntry, MaxCuaBlockedAppEntries)
	for i := range compact {
		compact[i] = CuaBlockedAppEntry{
			ID:        fmt.Sprintf("c-%03d", i),
			Label:     fmt.Sprintf("App %03d", i),
			MatchKind: CuaMatchKindProcessName,
			Pattern:   fmt.Sprintf("compact-%03d.exe", i),
			Source:    CuaBlockedSourceCustom,
		}
	}
	compactSnap, err := store.Save(compact)
	if err != nil {
		t.Fatalf("compact 200-entry Save failed: %v", err)
	}
	if len(compactSnap.Entries) != MaxCuaBlockedAppEntries {
		t.Fatalf("compact entries = %d, want %d", len(compactSnap.Entries), MaxCuaBlockedAppEntries)
	}
	if diskSnap := NewCuaBlockedAppsStore(dir).Snapshot(); !reflect.DeepEqual(compactSnap, diskSnap) {
		t.Fatalf("compact 200-entry reload diverged from memory")
	}
}

func TestCuaBlockedAppsStoreSetStateDirAtomicPublicationAndFailClosedCleanup(t *testing.T) {
	t1 := time.Date(2026, 12, 28, 6, 0, 0, 0, time.UTC)
	t2 := t1.Add(5 * time.Minute)

	dirA := filepath.Join(t.TempDir(), "dir-a")
	storeA := NewCuaBlockedAppsStore(dirA)
	storeA.SetNow(func() time.Time { return t1 })
	snapA, err := storeA.Save([]CuaBlockedAppEntry{
		{ID: "a1", Label: "Alpha", MatchKind: CuaMatchKindProcessName, Pattern: "alpha.exe", Source: CuaBlockedSourceCustom},
	})
	if err != nil {
		t.Fatalf("seed dirA: %v", err)
	}

	dirB := filepath.Join(t.TempDir(), "dir-b")
	storeB := NewCuaBlockedAppsStore(dirB)
	storeB.SetNow(func() time.Time { return t2 })
	snapB, err := storeB.Save([]CuaBlockedAppEntry{
		{ID: "b1", Label: "Beta", MatchKind: CuaMatchKindProcessName, Pattern: "beta.exe", Source: CuaBlockedSourceCustom},
	})
	if err != nil {
		t.Fatalf("seed dirB: %v", err)
	}

	emptyDir := filepath.Join(t.TempDir(), "empty-dir")

	writePrivateFile := func(t *testing.T, dir string, raw []byte) {
		t.Helper()
		if err := privatefs.WriteFile(filepath.Join(dir, CuaBlockedAppsFileName), raw, false); err != nil {
			t.Fatalf("write fixture in %s: %v", dir, err)
		}
	}

	corruptDir := filepath.Join(t.TempDir(), "corrupt-dir")
	writePrivateFile(t, corruptDir, []byte(`{"version":1,"entries":[broken`))

	unsupportedDir := filepath.Join(t.TempDir(), "unsupported-version-dir")
	writePrivateFile(t, unsupportedDir, []byte(`{"version":99,"updated_at":"2026-01-01T00:00:00Z","entries":[]}`))

	invalidEntriesDir := filepath.Join(t.TempDir(), "invalid-entries-dir")
	writePrivateFile(t, invalidEntriesDir, []byte(`{"version":1,"updated_at":"2026-01-01T00:00:00Z","entries":[{"match_kind":"process_name","pattern":"*"}]}`))

	oversizedDir := filepath.Join(t.TempDir(), "oversized-dir")
	writePrivateFile(t, oversizedDir, []byte(strings.Repeat("x", maxCuaBlockedAppsFileBytes+1)))

	t.Run("switches cleanly between valid, empty, and corrupted directories", func(t *testing.T) {
		store := NewCuaBlockedAppsStore(dirA)
		if !reflect.DeepEqual(store.Snapshot(), snapA) {
			t.Fatalf("initial dirA snapshot = %+v, want %+v", store.Snapshot(), snapA)
		}

		// (a) Switch to valid dirB.
		store.SetStateDir(dirB)
		if got := store.FilePath(); got != filepath.Join(dirB, CuaBlockedAppsFileName) {
			t.Fatalf("FilePath after dirB = %q, want %q", got, filepath.Join(dirB, CuaBlockedAppsFileName))
		}
		if got := store.Snapshot(); !reflect.DeepEqual(got, snapB) {
			t.Fatalf("snapshot after dirB = %+v, want %+v", got, snapB)
		}
		if matched, _, _, _ := store.MatchIdentity(CuaAppIdentity{ExeBase: "alpha.exe"}); matched {
			t.Fatal("stale rule from dirA remained active after switching to dirB")
		}
		if matched, _, fc, _ := store.MatchIdentity(CuaAppIdentity{ExeBase: "beta.exe"}); !matched || fc {
			t.Fatalf("expected beta.exe blocked after switching to dirB, got matched=%v fc=%v", matched, fc)
		}

		// (b) Switch to empty dir.
		store.SetStateDir(emptyDir)
		if got := store.FilePath(); got != filepath.Join(emptyDir, CuaBlockedAppsFileName) {
			t.Fatalf("FilePath after emptyDir = %q", got)
		}
		emptySnap := store.Snapshot()
		if emptySnap.FailClosed || emptySnap.FailClosedReason != "" || emptySnap.UpdatedAt != "" || len(emptySnap.Entries) != 0 {
			t.Fatalf("snapshot after emptyDir retained stale state: %+v", emptySnap)
		}
		if matched, _, _, _ := store.MatchIdentity(CuaAppIdentity{ExeBase: "beta.exe"}); matched {
			t.Fatal("stale rule from dirB remained active after switching to emptyDir")
		}

		// (c) Switch from valid dirA to each corrupted/invalid dir: zero stale rules and zero stale timestamp.
		failCases := []struct {
			name       string
			dir        string
			wantReason string
		}{
			{name: "corrupt JSON", dir: corruptDir, wantReason: "store_corrupted"},
			{name: "unsupported version", dir: unsupportedDir, wantReason: "store_unsupported_version"},
			{name: "invalid entries", dir: invalidEntriesDir, wantReason: "store_invalid_entries"},
			{name: "oversized unreadable", dir: oversizedDir, wantReason: "store_unreadable"},
		}
		for _, tc := range failCases {
			t.Run(tc.name, func(t *testing.T) {
				store.SetStateDir(dirA)
				if !reflect.DeepEqual(store.Snapshot(), snapA) {
					t.Fatalf("reset to dirA failed: %+v", store.Snapshot())
				}

				store.SetStateDir(tc.dir)
				if got := store.FilePath(); got != filepath.Join(tc.dir, CuaBlockedAppsFileName) {
					t.Fatalf("FilePath = %q, want %q", got, filepath.Join(tc.dir, CuaBlockedAppsFileName))
				}
				fcSnap := store.Snapshot()
				if !fcSnap.FailClosed || fcSnap.FailClosedReason != tc.wantReason {
					t.Fatalf("fail-closed metadata = (%v, %q), want (true, %q)", fcSnap.FailClosed, fcSnap.FailClosedReason, tc.wantReason)
				}
				if len(fcSnap.Entries) != 0 {
					t.Fatalf("stale entries leaked on fail-closed SetStateDir: %+v", fcSnap.Entries)
				}
				if fcSnap.UpdatedAt != "" {
					t.Fatalf("stale UpdatedAt %q leaked on fail-closed SetStateDir", fcSnap.UpdatedAt)
				}
			})
		}

		// Switching back to valid dirA recovers cleanly.
		store.SetStateDir(dirA)
		if got := store.Snapshot(); !reflect.DeepEqual(got, snapA) {
			t.Fatalf("recovery switch back to dirA = %+v, want %+v", got, snapA)
		}
	})

	t.Run("publishes stateDir and loaded state atomically without torn mid-load view", func(t *testing.T) {
		store := NewCuaBlockedAppsStore(dirA)

		inRead := make(chan struct{})
		releaseRead := make(chan struct{})
		store.mu.Lock()
		store.readFile = func(path string, maximum int64) ([]byte, error) {
			close(inRead)
			<-releaseRead
			return privatefs.ReadFile(path, maximum)
		}
		store.mu.Unlock()

		done := make(chan struct{})
		go func() {
			defer close(done)
			store.SetStateDir(corruptDir)
		}()

		select {
		case <-inRead:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for SetStateDir to enter readFile")
		}

		// While SetStateDir reads corruptDir, saveMu is held, hot reads do not
		// block, and FilePath + Snapshot both still report dirA consistently.
		if store.saveMu.TryLock() {
			store.saveMu.Unlock()
			t.Fatal("saveMu was unlocked while SetStateDir was reading disk")
		}
		if got := store.FilePath(); got != filepath.Join(dirA, CuaBlockedAppsFileName) {
			t.Fatalf("SetStateDir prematurely published FilePath=%q before load finished", got)
		}
		if got := store.Snapshot(); !reflect.DeepEqual(got, snapA) {
			t.Fatalf("mid-load Snapshot = %+v, want %+v", got, snapA)
		}

		close(releaseRead)
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for SetStateDir to finish")
		}

		if got := store.FilePath(); got != filepath.Join(corruptDir, CuaBlockedAppsFileName) {
			t.Fatalf("post-SetStateDir FilePath = %q, want %q", got, filepath.Join(corruptDir, CuaBlockedAppsFileName))
		}
		fcSnap := store.Snapshot()
		if !fcSnap.FailClosed || fcSnap.FailClosedReason != "store_corrupted" || len(fcSnap.Entries) != 0 || fcSnap.UpdatedAt != "" {
			t.Fatalf("post-SetStateDir corrupt snapshot = %+v", fcSnap)
		}
	})

	t.Run("in-place Load after corruption clears stale entries and timestamp", func(t *testing.T) {
		workDir := filepath.Join(t.TempDir(), "work")
		store := NewCuaBlockedAppsStore(workDir)
		store.SetNow(func() time.Time { return t1 })
		if _, err := store.Save([]CuaBlockedAppEntry{
			{ID: "w1", Label: "Work", MatchKind: CuaMatchKindProcessName, Pattern: "work.exe", Source: CuaBlockedSourceCustom},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		writePrivateFile(t, workDir, []byte("{broken"))
		store.Load()
		fcSnap := store.Snapshot()
		if !fcSnap.FailClosed || fcSnap.FailClosedReason != "store_corrupted" || len(fcSnap.Entries) != 0 || fcSnap.UpdatedAt != "" {
			t.Fatalf("in-place Load after corruption retained stale state: %+v", fcSnap)
		}
	})

	t.Run("concurrent SetStateDir, Save, and readers remain race-free and coherent", func(t *testing.T) {
		cDirA := filepath.Join(t.TempDir(), "concurrent-a")
		cDirB := filepath.Join(t.TempDir(), "concurrent-b")
		store := NewCuaBlockedAppsStore(cDirA)
		if _, err := store.Save([]CuaBlockedAppEntry{
			{ID: "ca", Label: "CA", MatchKind: CuaMatchKindProcessName, Pattern: "ca.exe", Source: CuaBlockedSourceCustom},
		}); err != nil {
			t.Fatalf("seed cDirA: %v", err)
		}
		seedB := NewCuaBlockedAppsStore(cDirB)
		if _, err := seedB.Save([]CuaBlockedAppEntry{
			{ID: "cb", Label: "CB", MatchKind: CuaMatchKindProcessName, Pattern: "cb.exe", Source: CuaBlockedSourceCustom},
		}); err != nil {
			t.Fatalf("seed cDirB: %v", err)
		}

		stop := make(chan struct{})
		errCh := make(chan error, 8)
		var (
			mutators sync.WaitGroup
			readers  sync.WaitGroup
		)

		for r := 0; r < 4; r++ {
			readers.Add(1)
			go func() {
				defer readers.Done()
				for {
					select {
					case <-stop:
						return
					default:
					}
					snap := store.Snapshot()
					if snap.FailClosed || len(snap.Entries) != 1 {
						errCh <- fmt.Errorf("unexpected snapshot during concurrent SetStateDir/Save: %+v", snap)
						return
					}
					_ = store.FilePath()
					_, _, fc, _ := store.MatchIdentity(CuaAppIdentity{ExeBase: snap.Entries[0].Pattern})
					if fc {
						errCh <- errors.New("unexpected failClosed from MatchIdentity")
						return
					}
				}
			}()
		}

		mutators.Add(2)
		go func() {
			defer mutators.Done()
			for i := 0; i < 20; i++ {
				if i%2 == 0 {
					store.SetStateDir(cDirB)
				} else {
					store.SetStateDir(cDirA)
				}
			}
		}()
		go func() {
			defer mutators.Done()
			for i := 0; i < 20; i++ {
				if _, err := store.Save([]CuaBlockedAppEntry{
					{
						ID:        fmt.Sprintf("cs-%d", i),
						Label:     fmt.Sprintf("CS %d", i),
						MatchKind: CuaMatchKindProcessName,
						Pattern:   fmt.Sprintf("cs-%d.exe", i),
						Source:    CuaBlockedSourceCustom,
					},
				}); err != nil {
					errCh <- err
					return
				}
			}
		}()

		mutators.Wait()
		close(stop)
		readers.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatal(err)
		}

		activeDir := filepath.Dir(store.FilePath())
		if memSnap, diskSnap := store.Snapshot(), NewCuaBlockedAppsStore(activeDir).Snapshot(); !reflect.DeepEqual(memSnap, diskSnap) {
			t.Fatalf("final state diverged from active dir %q: mem=%+v disk=%+v", activeDir, memSnap, diskSnap)
		}
	})
}
