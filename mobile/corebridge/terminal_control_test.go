package corebridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/herdr"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestTerminalOutputBufferTruncationPreservesUTF8(t *testing.T) {
	t.Parallel()
	// 90,000 three-byte CJK runes (270,000 bytes) + 4-byte emoji exceeds 256 KiB.
	for _, sample := range []struct {
		name string
		text string
	}{
		{name: "cjk_3byte", text: strings.Repeat("\u4e2d", 90_000)},
		{name: "emoji_4byte", text: "a" + strings.Repeat("🚀", 70_000)},
	} {
		t.Run(sample.name, func(t *testing.T) {
			var st terminalsRuntimeState
			got, replace := st.applyTerminalOutput(herdr.AttachOutput{Replace: true}, sample.text)
			if !replace {
				t.Fatalf("expected replace=true")
			}
			if len(got) > maxTerminalAttachBufferBytes {
				t.Fatalf("buffer len %d exceeds cap %d", len(got), maxTerminalAttachBufferBytes)
			}
			if !utf8.ValidString(got) {
				t.Fatalf("truncated attachBuffer is invalid UTF-8 (leading bytes=%x)", []byte(got[:min(8, len(got))]))
			}
			encoded, err := json.Marshal(TerminalAttachEventDTO{Kind: "output", Text: got, Replace: true})
			if err != nil {
				t.Fatalf("json.Marshal: %v", err)
			}
			if strings.Contains(string(encoded), `\ufffd`) || strings.Contains(string(encoded), "\uFFFD") {
				t.Fatalf("JSON output contains UTF-8 replacement character")
			}
		})
	}
}

func TestTerminalsConcurrentAttachStartDoesNotLeakOrphan(t *testing.T) {
	t.Parallel()
	harness := newFakeHerdrHarness()
	harness.disableWS = true

	fakeTeamHub, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(fakeTeamHub.Close)
	fakeTeamHub.SeedAllFixtures()

	// Add slight delay on /herdr-core/attach so concurrent start calls reliably overlap
	// during unlocked dial I/O.
	wrapped := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/herdr-core/attach") {
			time.Sleep(40 * time.Millisecond)
		}
		if harness.handleHerdr(w, r) {
			return
		}
		fakeTeamHub.Server.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(wrapped.Close)

	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), CacheDir: t.TempDir()})
	rt, err := StartWithOptions(cfg, host, StartOptions{
		CoalesceWindow:       5 * time.Millisecond,
		TerminalPollInterval: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              wrapped.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}

	// Race 6 concurrent attach.start calls across two terminals.
	addrs := []string{"local/t1", "vps/t2"}
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		addr := addrs[i%len(addrs)]
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, _ = dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.start", map[string]any{
				"address": addr,
				"observe": true,
			})
		}()
	}
	wg.Wait()

	ok, code, stopRes := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.stop", nil)
	if !ok || code != "" || stopRes.Active {
		t.Fatalf("terminals.attach.stop failed: ok=%v code=%s res=%+v", ok, code, stopRes)
	}

	// Allow any in-flight poll HTTP request from before stop to unwind, then reset count.
	time.Sleep(80 * time.Millisecond)
	harness.mu.Lock()
	harness.readCount = 0
	harness.mu.Unlock()

	// Wait longer than 3x TerminalPollInterval (50ms) to prove zero orphan pollers remain.
	time.Sleep(180 * time.Millisecond)
	harness.mu.Lock()
	leakedPolls := harness.readCount
	harness.mu.Unlock()
	if leakedPolls != 0 {
		t.Fatalf("orphaned AttachClient still issued %d /terminal/read poll(s) after attach.stop", leakedPolls)
	}
}

func TestTerminalsPollingFallbackAllowsControlToggleAndRestActions(t *testing.T) {
	t.Parallel()
	harness := newFakeHerdrHarness()
	harness.disableWS = true
	rt, _ := startConnectedTerminalsRuntime(t, harness)

	ok, code, att := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.start", map[string]any{
		"address": "local/t1",
		"observe": true,
	})
	if !ok || code != "" || !att.Active || att.Mode != string(herdr.AttachModePolling) || !att.Observe {
		t.Fatalf("expected active observe polling attach, got ok=%v code=%s %+v", ok, code, att)
	}

	// While observing in polling mode, all mutating actions must fail closed with OBSERVE_ONLY.
	for _, action := range []string{"terminals.sendPrompt", "terminals.sendKeys", "terminals.interrupt", "terminals.kill"} {
		blocked, errCode, _ := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, action, map[string]any{
			"address":     "local/t1",
			"computer_id": att.ComputerID,
			"text":        "echo blocked",
			"keys":        []string{"y"},
		})
		if blocked || errCode != "OBSERVE_ONLY" {
			t.Fatalf("%s should reject polling observer with OBSERVE_ONLY, got ok=%v code=%s", action, blocked, errCode)
		}
	}

	// Explicitly taking control in polling mode must succeed and unlock REST actions.
	ok, code, modeRes := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.mode", map[string]any{
		"address":     "local/t1",
		"computer_id": att.ComputerID,
		"observe":     false,
	})
	if !ok || code != "" || !modeRes.Active || modeRes.Mode != string(herdr.AttachModePolling) || modeRes.Observe {
		t.Fatalf("expected polling control takeover to succeed, got ok=%v code=%s %+v", ok, code, modeRes)
	}

	ok, code, sendRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.sendPrompt", map[string]any{
		"address":     "local/t1",
		"computer_id": att.ComputerID,
		"text":        "go test ./...",
	})
	if !ok || code != "" || !sendRes.Sent {
		t.Fatalf("sendPrompt in polling control mode failed: ok=%v code=%s %+v", ok, code, sendRes)
	}
	ok, code, _ = dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.sendKeys", map[string]any{
		"address":     "local/t1",
		"computer_id": att.ComputerID,
		"keys":        []string{"y"},
	})
	if !ok || code != "" {
		t.Fatalf("sendKeys in polling control mode failed: ok=%v code=%s", ok, code)
	}
	ok, code, _ = dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.interrupt", map[string]any{
		"address":     "local/t1",
		"computer_id": att.ComputerID,
	})
	if !ok || code != "" {
		t.Fatalf("interrupt in polling control mode failed: ok=%v code=%s", ok, code)
	}

	// Releasing control back to observe-only re-locks mutating actions.
	ok, code, relRes := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.mode", map[string]any{
		"address":     "local/t1",
		"computer_id": att.ComputerID,
		"observe":     true,
	})
	if !ok || code != "" || !relRes.Observe {
		t.Fatalf("expected release to observe=true, got ok=%v code=%s %+v", ok, code, relRes)
	}
	ok, code, _ = dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.sendPrompt", map[string]any{
		"address":     "local/t1",
		"computer_id": att.ComputerID,
		"text":        "should reject",
	})
	if ok || code != "OBSERVE_ONLY" {
		t.Fatalf("expected OBSERVE_ONLY after releasing polling control, got ok=%v code=%s", ok, code)
	}
}

func TestTerminalsCompanionModeAllowsEmptyComputerIDControl(t *testing.T) {
	t.Parallel()
	harness := newFakeHerdrHarness()
	fakeTeamHub, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(fakeTeamHub.Close)
	fakeTeamHub.SeedAllFixtures()

	wrapped := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if harness.handleHerdr(w, r) {
			return
		}
		fakeTeamHub.Server.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(wrapped.Close)

	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), CacheDir: t.TempDir()})
	rt, err := StartWithOptions(cfg, host, StartOptions{
		CoalesceWindow:       5 * time.Millisecond,
		TerminalPollInterval: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	// Connect in Companion mode with a host profile; attach and toggle mode with empty computer_id.
	profile := config.HostProfile{
		ID:             "companion_host",
		Name:           "Studio Mac",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     wrapped.URL,
		AllowPlainHTTP: true,
		SessionMode:    "dedicated",
		AddedAt:        time.Now().UTC(),
	}
	if err := rt.cfgStore.UpsertHost(profile); err != nil {
		t.Fatalf("UpsertHost: %v", err)
	}
	if err := rt.cfgStore.SaveSecret(profile.ID, fakeTeamHub.ValidToken); err != nil {
		t.Fatalf("SaveSecret: %v", err)
	}
	if err := rt.store.ConnectHost(t.Context(), profile.ID); err != nil {
		t.Fatalf("ConnectHost: %v", err)
	}

	ok, code, att := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.start", map[string]any{
		"address": "local/t1",
		"observe": true,
	})
	if !ok || code != "" || !att.Active || !att.Observe {
		t.Fatalf("companion attach.start failed: ok=%v code=%s %+v", ok, code, att)
	}

	// Empty computer_id must be accepted in AuthModeCompanion and return the resolved computer_id.
	ok, code, modeRes := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.mode", map[string]any{
		"address":     "local/t1",
		"computer_id": "",
		"observe":     false,
	})
	if !ok || code != "" || !modeRes.Active || modeRes.Observe {
		t.Fatalf("companion mode switch with empty computer_id failed: ok=%v code=%s %+v", ok, code, modeRes)
	}
	if modeRes.ComputerID != att.ComputerID {
		t.Fatalf("expected resolved computer_id %q, got %q", att.ComputerID, modeRes.ComputerID)
	}

	// Wrong explicit computer_id must still be rejected.
	ok, code, _ = dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.mode", map[string]any{
		"address":     "local/t1",
		"computer_id": "wrong_computer",
		"observe":     true,
	})
	if ok || code != "ATTACH_REQUIRED" {
		t.Fatalf("expected wrong computer_id rejection, got ok=%v code=%s", ok, code)
	}
}
