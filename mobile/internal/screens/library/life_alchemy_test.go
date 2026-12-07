package library

import (
	"bytes"
	"context"
	"image/png"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func waitCond(t *testing.T, timeout time.Duration, desc string, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func saveAlchemyPreviewPNG(t *testing.T, dir, name string, tt *ui.Tester) {
	t.Helper()
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", dir, err)
	}
	img := tt.Image()
	if img == nil {
		t.Fatalf("nil image for %s", name)
	}
	f, err := os.Create(filepath.Join(dir, name))
	if err != nil {
		t.Fatalf("create %s: %v", name, err)
	}
	defer func() { _ = f.Close() }()
	if err := png.Encode(f, img); err != nil {
		t.Fatalf("encode %s: %v", name, err)
	}
}

func setupLifeAlchemyScreen(t *testing.T) (*testutil.FakeServer, *Screen, string, func() []string) {
	t.Helper()
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	fs, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	fs.SeedLifeAlchemyFixtures()
	t.Cleanup(fs.Close)

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        fs.URL,
		Mode:           api.AuthModeCompanion,
		Token:          fs.ValidToken,
		TLSFingerprint: fs.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	dataDir := t.TempDir()
	dbPath := filepath.Join(dataDir, "cache.sqlite")
	cs, err := cache.Open(context.Background(), dbPath)
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	t.Cleanup(func() { _ = cs.Close() })

	var toastMu sync.Mutex
	var toasts []string
	scr := New(Deps{
		Client:   cl,
		Cache:    cs,
		TenantID: fs.TenantID,
		ShowToast: func(msg string) {
			toastMu.Lock()
			toasts = append(toasts, msg)
			toastMu.Unlock()
		},
	})
	t.Cleanup(scr.Close)

	getToasts := func() []string {
		toastMu.Lock()
		defer toastMu.Unlock()
		return append([]string(nil), toasts...)
	}
	return fs, scr, dataDir, getToasts
}

func assertNoDiskSentinel(t *testing.T, dir string, sentinels ...string) {
	t.Helper()
	err := filepath.Walk(dir, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil || info == nil || info.IsDir() {
			return walkErr
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, s := range sentinels {
			if bytes.Contains(raw, []byte(s)) {
				t.Fatalf("forbidden #05 sentinel %q persisted to %s", s, path)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk %s: %v", dir, err)
	}
}

func TestLifeAlchemyLifecycleRedactionAndRAMOnly(t *testing.T) {
	fs, scr, dataDir, getToasts := setupLifeAlchemyScreen(t)

	// 1. Refresh populates strictly in-memory redacted overview (never touches SQLite).
	scr.Refresh(context.Background())
	scr.mu.Lock()
	ov := scr.alchemy.overview
	redacted := scr.alchemy.redact
	scr.mu.Unlock()
	if ov == nil || !redacted || !ov.Redacted {
		t.Fatalf("expected redacted in-memory overview after Refresh, got ov=%v redact=%v", ov != nil, redacted)
	}
	if len(ov.Tickets) != 2 || !strings.Contains(ov.Tickets[0].Highlights[0].Text, "[person]") {
		t.Fatalf("unexpected redacted highlights: %+v", ov.Tickets)
	}

	// 2. Open sheet & temporarily reveal original text (redact=false).
	scr.OpenLifeAlchemy()
	if !scr.IsLifeAlchemyOpen() {
		t.Fatalf("expected sheet open")
	}
	scr.refreshLifeAlchemyAsync(false)
	waitCond(t, 2*time.Second, "unmasked overview", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return !scr.alchemy.loading && scr.alchemy.overview != nil && !scr.alchemy.redact &&
			strings.Contains(scr.alchemy.overview.Tickets[0].Highlights[0].Text, "Alex")
	})

	// 3. Closing sheet immediately resets redact=true, drops unmasked data, and reloads masked projection.
	scr.CloseLifeAlchemy()
	scr.mu.Lock()
	if scr.alchemy.open || !scr.alchemy.redact {
		scr.mu.Unlock()
		t.Fatalf("expected close to restore redact=true")
	}
	scr.mu.Unlock()
	waitCond(t, 2*time.Second, "re-redacted overview after close", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return !scr.alchemy.loading && scr.alchemy.overview != nil && scr.alchemy.overview.Redacted &&
			strings.Contains(scr.alchemy.overview.Tickets[0].Highlights[0].Text, "[person]")
	})

	// 4. Ticket back save: >280 runes rejected locally.
	tooLong := strings.Repeat("x", api.MaxLifeAlchemyNoteRunes+1)
	scr.saveTicketBackAsync("lt_2026_12", tooLong, api.LifeTicketStampSpark)
	scr.mu.Lock()
	lenErr := scr.alchemy.ticketErrByID["lt_2026_12"]
	scr.mu.Unlock()
	if lenErr == "" {
		t.Fatalf("expected local 280-rune validation error")
	}

	// 5. Ticket back save: 422 SENSITIVE_INPUT_BLOCKED surfaces safe localized error without raw secret.
	scr.saveTicketBackAsync("lt_2026_12", "oops sk-live-TOPSECRET123", api.LifeTicketStampSpark)
	waitCond(t, 2*time.Second, "sensitive error state", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return scr.alchemy.savingTicketID == "" && scr.alchemy.ticketErrByID["lt_2026_12"] != ""
	})
	scr.mu.Lock()
	sensErr := scr.alchemy.ticketErrByID["lt_2026_12"]
	scr.mu.Unlock()
	if strings.Contains(sensErr, "sk-live-") || strings.Contains(sensErr, "TOPSECRET123") {
		t.Fatalf("sensitive error leaked raw token: %q", sensErr)
	}

	// 6. Ticket back save: valid note & stamp succeeds and flips card back to front.
	scr.mu.Lock()
	scr.alchemy.flippedByID["lt_2026_12"] = true
	scr.mu.Unlock()
	scr.saveTicketBackAsync("lt_2026_12", "Kept weekends calm and offline.", api.LifeTicketStampSprout)
	waitCond(t, 2*time.Second, "saved ticket reflection", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return scr.alchemy.savingTicketID == "" && !scr.alchemy.flippedByID["lt_2026_12"] &&
			scr.alchemy.overview.Tickets[0].StampKind == api.LifeTicketStampSprout
	})

	// 7. Flashback save_note & skip.
	scr.mu.Lock()
	fb := *scr.alchemy.overview.SlowFlashback
	scr.mu.Unlock()
	scr.triggerFlashbackActionAsync(fb, api.LifeFlashbackActionSaveNote)
	waitCond(t, 2*time.Second, "flashback save toast", func() bool {
		scr.mu.Lock()
		busy := scr.alchemy.flashbackBusy
		scr.mu.Unlock()
		return !busy && len(getToasts()) >= 2
	})
	scr.triggerFlashbackActionAsync(fb, api.LifeFlashbackActionSkip)
	waitCond(t, 2*time.Second, "flashback cleared after skip", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return !scr.alchemy.flashbackBusy && scr.alchemy.overview.SlowFlashback == nil
	})

	// 8. Undercurrent action (try) clears feedbackDraft on UI thread & updates status.
	scr.alchemy.feedbackDraft = "Will try 5 min mornings"
	scr.triggerUndercurrentActionAsync("lue_morning_notes", api.LifeUndercurrentActionTry, scr.alchemy.feedbackDraft)
	waitCond(t, 2*time.Second, "undercurrent trying status", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return !scr.alchemy.undercurrentBusy && scr.alchemy.overview.Undercurrent.Status == api.LifeUndercurrentStatusTrying
	})
	scr.drainPending()
	if scr.alchemy.feedbackDraft != "" {
		t.Fatalf("expected feedbackDraft cleared after action, got %q", scr.alchemy.feedbackDraft)
	}

	// 9. Generate new monthly stub.
	beforeGen := fs.LifeAlchemyState().GenerateCalls
	scr.generateLifeTicketAsync()
	waitCond(t, 2*time.Second, "generated monthly stub", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return !scr.alchemy.generating && !scr.alchemy.loading && fs.LifeAlchemyState().GenerateCalls > beforeGen
	})

	// 10. Confirm ZERO #05 Life Alchemy payload was written to SQLite/disk.
	assertNoDiskSentinel(t, dataDir,
		"LX-202612-01",
		"Slow mornings made the heavy ship week",
		"Kept weekends calm and offline.",
		"Autumn rain note",
		"Walked home from Ming studio",
		"lue_morning_notes",
		"TOPSECRET123",
	)

	// 11. ResetForHostChange wipes all RAM state and forces redact=true.
	scr.ResetForHostChange()
	scr.mu.Lock()
	if scr.alchemy.overview != nil || !scr.alchemy.redact || len(scr.alchemy.flippedByID) != 0 {
		scr.mu.Unlock()
		t.Fatalf("expected ResetForHostChange to wipe RAM-only state")
	}
	scr.mu.Unlock()
}

func TestLifeAlchemyRenderAllViewportsAndPreviews(t *testing.T) {
	previewDir := os.Getenv("WAVE1_05_PREVIEW_DIR")
	fs, scr, _, _ := setupLifeAlchemyScreen(t)
	fs.SeedAllFixtures()
	scr.Refresh(context.Background())

	phoneVP := testutil.StandardMobileViewports[1] // 390x844
	foldVP := phoneVP
	foldVP.Name = "foldable_720x840"
	foldVP.Width = 720
	foldVP.Height = 840

	// 1. Library -> Memory top single-card entry (Light 390x844).
	scr.SelectSegment(SegmentMemory)
	ttMem := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, phoneVP)
	testutil.SettleAnimations(ttMem)
	if !ttMem.HasText("SLOW FLASHBACK") || !ttMem.HasText("Open wall") {
		t.Fatalf("expected quiet slow flashback top card in Library -> Memory")
	}
	saveAlchemyPreviewPNG(t, previewDir, "01_memory_top_flashback_light_390x844.png", ttMem)

	// 2. Full perforated ticket wall (Light 390x844).
	ttLight := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewLifeAlchemyContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttLight)
	if !ttLight.HasText("Life Receipts") || !ttLight.HasText("Print stub") {
		t.Fatalf("expected ticket wall header in light mode")
	}
	saveAlchemyPreviewPNG(t, previewDir, "02_alchemy_wall_light_390x844.png", ttLight)

	// 3. Full perforated ticket wall (Dark 390x844).
	ttDark := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.ViewLifeAlchemyContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttDark)
	saveAlchemyPreviewPNG(t, previewDir, "03_alchemy_wall_dark_390x844.png", ttDark)

	// 4. Foldable / tablet two-column wall (Light 720x840).
	ttFold := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewLifeAlchemyContent(c, true)
	}, foldVP)
	testutil.SettleAnimations(ttFold)
	saveAlchemyPreviewPNG(t, previewDir, "04_alchemy_wall_foldable_720x840.png", ttFold)

	// 5. Simplified Chinese localized wall (Light 390x844).
	i18n.SetPreference(config.LanguageZhHans)
	ttZh := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewLifeAlchemyContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttZh)
	if !ttZh.HasText("\u4eba\u751f\u7968\u6839") || !ttZh.HasText("\u5370\u51fa\u7968\u6839") {
		t.Fatalf("expected zh-Hans ticket wall labels")
	}
	saveAlchemyPreviewPNG(t, previewDir, "05_alchemy_wall_zh_light_390x844.png", ttZh)
	i18n.SetPreference(config.LanguageEN)

	// 6. Flipped-over back of stub with 6 woodcut stamps + reflection editor + source provenance.
	scr.mu.Lock()
	scr.alchemy.flippedByID["lt_2026_12"] = true
	note := "Slow mornings made the heavy ship week feel strangely calm."
	scr.alchemy.draftNoteByID["lt_2026_12"] = &note
	scr.alchemy.draftStampByID["lt_2026_12"] = api.LifeTicketStampCompass
	scr.alchemy.scroll = ui.ScrollState{}
	scr.mu.Unlock()
	ttBack := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewLifeAlchemyContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttBack)
	// Scroll down past slow flashback card to frame the flipped stub cleanly.
	ttBack.Scroll(195, 420, 0, 270)
	testutil.SettleAnimations(ttBack)
	saveAlchemyPreviewPNG(t, previewDir, "06_alchemy_ticket_back_light_390x844.png", ttBack)

	// 7. Scrolled down to quiet 14-day undercurrent experiment (surfaced state).
	scr.mu.Lock()
	scr.alchemy.flippedByID["lt_2026_12"] = false
	scr.alchemy.scroll = ui.ScrollState{}
	scr.mu.Unlock()
	ttUC := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewLifeAlchemyContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttUC)
	for range 6 {
		ttUC.Scroll(195, 420, 0, 320)
		ttUC.Frame()
	}
	testutil.SettleAnimations(ttUC)
	saveAlchemyPreviewPNG(t, previewDir, "07_alchemy_undercurrent_light_390x844.png", ttUC)

	// 8. Collecting (< 14 days) state undercurrent + sample preview banner.
	scr.mu.Lock()
	ovSample := *scr.alchemy.overview
	ovSample.SamplePreview = true
	ovSample.SlowFlashback = nil
	ovSample.Tickets = ovSample.Tickets[:1]
	ovSample.Tickets[0].IsSample = true
	ovSample.Undercurrent = api.LifeUndercurrentSummary{
		Status:       api.LifeUndercurrentStatusCollecting,
		EvidenceDays: 9,
		RequiredDays: 14,
	}
	scr.alchemy.overview = &ovSample
	scr.alchemy.scroll = ui.ScrollState{}
	scr.mu.Unlock()
	ttCollect := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewLifeAlchemyContent(c, true)
	}, phoneVP)
	testutil.SettleAnimations(ttCollect)
	ttCollect.Scroll(195, 420, 0, 320)
	testutil.SettleAnimations(ttCollect)
	saveAlchemyPreviewPNG(t, previewDir, "08_alchemy_collecting_sample_light_390x844.png", ttCollect)
}

func TestLifeAlchemyOverlappingRefreshDoesNotStrandBusyFlagsOrLeakUnredacted(t *testing.T) {
	fs, scr, _, _ := setupLifeAlchemyScreen(t)
	fs.SeedAllFixtures()
	scr.Refresh(context.Background())

	genEntered := make(chan struct{})
	releaseGen := make(chan struct{})
	saveEntered := make(chan struct{})
	releaseSave := make(chan struct{})
	var genOnce, saveOnce sync.Once
	var unredactedOverviewAfterClose atomic.Int32
	var closedUnredacted atomic.Bool

	fs.SetBeforeServe(func(_ http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/life-alchemy/tickets/generate") {
			genOnce.Do(func() { close(genEntered) })
			select {
			case <-releaseGen:
			case <-r.Context().Done():
			}
		} else if r.Method == http.MethodPatch && strings.Contains(r.URL.Path, "/life-alchemy/tickets/") {
			saveOnce.Do(func() { close(saveEntered) })
			select {
			case <-releaseSave:
			case <-r.Context().Done():
			}
		} else if strings.HasSuffix(r.URL.Path, "/life-alchemy/overview") && closedUnredacted.Load() {
			if r.URL.Query().Get("redact") == "false" {
				unredactedOverviewAfterClose.Add(1)
			}
		}
		return false
	})

	// Enter unredacted mode and start both generate + ticket save while overlapping
	// CloseLifeAlchemy (which triggers refreshLifeAlchemyAsync(true) and increments overviewGen).
	scr.OpenLifeAlchemy()
	scr.refreshLifeAlchemyAsync(false)
	waitCond(t, 2*time.Second, "unredacted overview loaded", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return !scr.alchemy.loading && !scr.alchemy.redact && scr.alchemy.overview != nil
	})

	scr.generateLifeTicketAsync()
	scr.saveTicketBackAsync("lt_2026_12", "Evening note", api.LifeTicketStampLantern)

	select {
	case <-genEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for generateLifeTicketAsync request")
	}
	select {
	case <-saveEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for saveTicketBackAsync request")
	}

	// Closing an unredacted sheet wipes overview, restores redact=true, and fires
	// refreshLifeAlchemyAsync(true). Previously incrementing the shared gen stranded
	// generating=true and savingTicketID!="" permanently.
	closedUnredacted.Store(true)
	scr.CloseLifeAlchemy()

	close(releaseSave)
	close(releaseGen)

	waitCond(t, 3*time.Second, "all mutation busy flags cleared after overlapping refresh", func() bool {
		scr.mu.Lock()
		defer scr.mu.Unlock()
		return !scr.alchemy.generating && scr.alchemy.savingTicketID == "" && !scr.alchemy.loading
	})

	scr.mu.Lock()
	redacted := scr.alchemy.redact
	ov := scr.alchemy.overview
	scr.mu.Unlock()
	if !redacted {
		t.Fatal("expected redaction to stay enabled after CloseLifeAlchemy")
	}
	if ov != nil && !ov.Redacted {
		t.Fatal("expected overview in RAM after CloseLifeAlchemy to remain redacted")
	}
	if got := unredactedOverviewAfterClose.Load(); got != 0 {
		t.Fatalf("expected zero redact=false overview re-fetches after CloseLifeAlchemy, got %d", got)
	}
}

func TestLifeAlchemyFallbackEntryAndFlipPreservesUnsavedDraft(t *testing.T) {
	_, scr, _, _ := setupLifeAlchemyScreen(t)
	phoneVP := testutil.StandardMobileViewports[1]
	tallVP := phoneVP
	tallVP.Height = 1600

	// 1. Even before Refresh (overview == nil), Memory keeps a static Life Alchemy entry card visible.
	scr.SelectSegment(SegmentMemory)
	ttEmpty := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, phoneVP)
	ttEmpty.Frame()
	if !ttEmpty.HasText(i18n.T("alchemy.entry_title")) || !ttEmpty.HasText(i18n.T("alchemy.open_wall_btn")) {
		t.Fatalf("expected fallback Life Alchemy entry card when overview is nil, texts=%v", ttEmpty.Texts())
	}

	// 2. Back-side reflection uses multi-line TextArea (>=84pt) and preserves unsaved draft across flip.
	scr.Refresh(context.Background())
	const unsavedNote = "Unsaved weekend reflection that must survive flipping"
	draftCopy := unsavedNote
	scr.mu.Lock()
	scr.alchemy.flippedByID["lt_2026_12"] = true
	scr.alchemy.draftNoteByID["lt_2026_12"] = &draftCopy
	scr.alchemy.draftStampByID["lt_2026_12"] = api.LifeTicketStampSpark
	scr.alchemy.scroll = ui.ScrollState{}
	scr.mu.Unlock()

	ttWall := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.ViewLifeAlchemyContent(c, true)
	}, tallVP)
	ttWall.Frame()

	foundNoteField := false
	var noteHeight float32
	for _, info := range ttWall.AccessAll() {
		if info.Name == i18n.T("alchemy.reflection_label") && info.Value == unsavedNote {
			foundNoteField = true
			noteHeight = info.Bounds.H
			break
		}
	}
	if !foundNoteField {
		t.Fatalf("missing back-side reflection TextArea %q with value %q", i18n.T("alchemy.reflection_label"), unsavedNote)
	}
	if noteHeight < 84 {
		t.Fatalf("expected multi-line reflection TextArea height >= 84pt, got %.1f", noteHeight)
	}

	// Flip back to front, then flip to back again -> unsaved draft and stamp must remain intact.
	if err := ttWall.Click(i18n.T("alchemy.flip_to_front_btn")); err != nil {
		t.Fatalf("click flip to front: %v", err)
	}
	ttWall.Frame()
	if err := ttWall.Click(i18n.T("alchemy.flip_to_back_btn")); err != nil {
		t.Fatalf("click flip to back: %v", err)
	}
	ttWall.Frame()

	scr.mu.Lock()
	gotPtr := scr.alchemy.draftNoteByID["lt_2026_12"]
	gotStamp := scr.alchemy.draftStampByID["lt_2026_12"]
	scr.mu.Unlock()
	if gotPtr == nil || *gotPtr != unsavedNote {
		gotVal := ""
		if gotPtr != nil {
			gotVal = *gotPtr
		}
		t.Fatalf("unsaved back-side draft overwritten on flip: got %q, want %q", gotVal, unsavedNote)
	}
	if gotStamp != api.LifeTicketStampSpark {
		t.Fatalf("unsaved back-side stamp lost on flip: got %q, want %q", gotStamp, api.LifeTicketStampSpark)
	}
}
