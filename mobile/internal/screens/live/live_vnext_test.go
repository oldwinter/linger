package live_test

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestLiveSystemMonitorSSEAndSpeechControl(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	_, store, ctl := setupLiveHarness(t)
	defer ctl.Close()

	ctl.SelectSegment(live.SegmentCompute)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Open Live System Monitor sheet (consumes REST + SSE telemetry).
	ctl.OpenComputeSection("comp_mac_1", "telemetry")
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
		if tt.HasText("Apple M4 Pro") && tt.HasText("68.4 tok/s") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("Apple M4 Pro") || !tt.HasText("68.4 tok/s") {
		t.Fatalf("expected live System Monitor hardware & inference telemetry, texts=%v", tt.Texts())
	}

	// Wait for sheet entrance animation so Pause Stream is inside viewport bounds.
	for range 8 {
		r, ok := tt.Find(i18n.T("live.telemetry.pause_btn"))
		if ok && r.Y >= 60 && r.Y+r.H <= 800 {
			break
		}
		tt.Advance(250 * time.Millisecond)
		tt.Frame()
	}

	// Pause SSE stream cleanly via Pause button.
	if err := tt.Click(i18n.T("live.telemetry.pause_btn")); err != nil {
		t.Fatalf("click Pause: %v", err)
	}
	tt.Frame()
	if !tt.HasText(i18n.T("live.telemetry.paused")) {
		t.Fatalf("expected Paused status pill after clicking Pause")
	}

	// Close telemetry sheet.
	ctl.Close()

	// 2. Open Local Speech sheet and trigger model Load action.
	ctl.OpenComputeSection("comp_mac_1", "speech")
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		tt.Advance(200 * time.Millisecond)
		tt.Frame()
		if tt.HasText("SenseVoice Small") && tt.HasText("Whisper Large v3 Turbo") {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !tt.HasText("SenseVoice Small") {
		t.Fatalf("expected Local Speech model catalog in sheet, texts=%v", tt.Texts())
	}
}

func TestLiveActiveRunsStatusFiltering(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageSystem) })
	i18n.SetPreference(config.LanguageEN)

	_, store, ctl := setupLiveHarness(t)
	defer ctl.Close()

	ctl.SelectSegment(live.SegmentRuns)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if !tt.HasText("Scout") {
		t.Fatalf("expected active run Scout in All filter")
	}

	// Filter to Aborted (none in seed fixtures) -> shows filtered empty state with Reset button.
	if err := tt.Click(i18n.T("live.runs.filter_aborted")); err != nil {
		t.Fatalf("click Aborted filter: %v", err)
	}
	tt.Frame()
	if !tt.HasText(i18n.T("live.runs.filter_empty_title")) {
		t.Fatalf("expected filtered empty state when no aborted runs exist")
	}

	// Reset filter brings Scout back.
	if err := tt.Click(i18n.T("live.runs.filter_reset")); err != nil {
		t.Fatalf("click Reset filter: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Scout") {
		t.Fatalf("expected Scout visible again after resetting filter")
	}
}
