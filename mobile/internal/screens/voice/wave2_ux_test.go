package voice_test

import (
	"context"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
	voicecore "github.com/oldwinter/linger/mobile/internal/voice"
)

func TestWave2VoiceSheetDismissMinimizesActiveCallAndEndCallDisconnects(t *testing.T) {
	_, store, scr, _, _, transport := setupVoiceScreenHarness(t)

	scr.Open("room_general", "Product Launch")
	waitUI(t, func() bool {
		return scr.Controller().Snapshot().Policy != nil
	})
	if err := scr.Controller().Connect(context.Background(), "room_general", "Product Launch", api.VoicePurposeChatLive); err != nil {
		t.Fatalf("Connect: %v", err)
	}

	transport.mu.Lock()
	rm := transport.last
	transport.mu.Unlock()
	if rm == nil {
		t.Fatal("expected connected fake voice room")
	}

	vp := testutil.StandardMobileViewports[1]
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			scr.ViewSheet(c, store.Snapshot())
		})
	}, vp)
	settleSheet := func() {
		for range 30 {
			tt.Advance(32 * time.Millisecond)
			tt.Frame()
		}
	}
	tt.Frame()
	settleSheet()

	if !scr.IsOpen() || !scr.IsCallActive() || scr.IsMinimizedActive() {
		t.Fatalf("expected open active call before minimize: open=%v active=%v minimized=%v",
			scr.IsOpen(), scr.IsCallActive(), scr.IsMinimizedActive())
	}

	// Tap backdrop above the sheet (y=20) to dismiss while live -> MUST minimize without disconnecting!
	tt.ClickAt(float32(vp.Width)/2, 20)
	settleSheet()

	if scr.IsOpen() {
		t.Fatal("expected Voice sheet minimized after backdrop tap")
	}
	if !scr.IsCallActive() || !scr.IsMinimizedActive() {
		t.Fatalf("expected active call preserved when minimized: active=%v minimized=%v phase=%v",
			scr.IsCallActive(), scr.IsMinimizedActive(), scr.Controller().Snapshot().Phase)
	}
	rm.mu.Lock()
	wasDisconnected := rm.disconnected
	rm.mu.Unlock()
	if wasDisconnected {
		t.Fatal("dismissing Voice sheet during active call must NOT call Disconnect")
	}

	// Reopen restores the Voice sheet with the live call intact.
	scr.Reopen()
	settleSheet()
	if !scr.IsOpen() || scr.IsMinimizedActive() {
		t.Fatal("expected Reopen to present Voice sheet again")
	}

	// Explicit End Call button disconnects cleanly.
	if err := tt.Click(i18n.T("voice.btn.disconnect")); err != nil {
		t.Fatalf("click End Call: %v (texts=%v)", err, tt.Texts())
	}
	waitUI(t, func() bool {
		return scr.Controller().Snapshot().Phase == voicecore.PhaseIdle
	})
	rm.mu.Lock()
	wasDisconnected = rm.disconnected
	rm.mu.Unlock()
	if !wasDisconnected {
		t.Fatal("expected explicit End Call button to call Disconnect")
	}
}
