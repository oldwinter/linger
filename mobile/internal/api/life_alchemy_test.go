package api_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestLifeAlchemyClientRoutesAndGuards(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)
	fs, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer fs.Close()
	fs.SeedLifeAlchemyFixtures()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        fs.URL,
		Mode:           api.AuthModeCompanion,
		Token:          fs.ValidToken,
		TLSFingerprint: fs.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	// 1. Overview defaults strictly to redact=true.
	ov, err := cl.GetLifeAlchemyOverview(ctx, fs.TenantID, api.LifeAlchemyOverviewOptions{})
	if err != nil {
		t.Fatalf("GetLifeAlchemyOverview(default): %v", err)
	}
	if !ov.Redacted {
		t.Fatalf("expected default overview to be redacted")
	}
	if !fs.LifeAlchemyState().LastOverviewRedact {
		t.Fatalf("expected server to observe redact=true by default")
	}
	if len(ov.Tickets) != 2 || ov.SlowFlashback == nil || ov.Undercurrent.Experiment == nil {
		t.Fatalf("unexpected fixture counts: tickets=%d fb=%v uc=%v", len(ov.Tickets), ov.SlowFlashback != nil, ov.Undercurrent.Experiment != nil)
	}
	if !strings.Contains(ov.Tickets[0].Highlights[0].Text, "[person]") {
		t.Fatalf("expected masked highlight, got %q", ov.Tickets[0].Highlights[0].Text)
	}

	// 2. Explicit redact=false returns unmasked server projection.
	unmasked := false
	ovRaw, err := cl.GetLifeAlchemyOverview(ctx, fs.TenantID, api.LifeAlchemyOverviewOptions{
		Redact: &unmasked,
		Months: 12,
		Day:    "2026-12-08",
	})
	if err != nil {
		t.Fatalf("GetLifeAlchemyOverview(unmasked): %v", err)
	}
	if ovRaw.Redacted {
		t.Fatalf("expected unmasked overview")
	}
	if !strings.Contains(ovRaw.Tickets[0].Highlights[0].Text, "Alex") {
		t.Fatalf("expected unmasked highlight, got %q", ovRaw.Tickets[0].Highlights[0].Text)
	}
	if !strings.Contains(ovRaw.SlowFlashback.Excerpt, "Ming") {
		t.Fatalf("expected unmasked flashback excerpt, got %q", ovRaw.SlowFlashback.Excerpt)
	}

	// 3. Invalid client day/month inputs fail locally before hitting the wire.
	if _, err := cl.GetLifeAlchemyOverview(ctx, fs.TenantID, api.LifeAlchemyOverviewOptions{Day: "2026/12/08"}); err == nil {
		t.Fatalf("expected error for malformed day")
	}
	badMonth := "2026-13"
	if _, err := cl.GenerateLifeAlchemyTicket(ctx, fs.TenantID, api.GenerateLifeTicketRequest{MonthKey: &badMonth}); err == nil {
		t.Fatalf("expected error for invalid month_key")
	}

	// 4. Generate ticket for 2026-10 defaults redact=true.
	oct := "2026-10"
	gen, err := cl.GenerateLifeAlchemyTicket(ctx, fs.TenantID, api.GenerateLifeTicketRequest{MonthKey: &oct})
	if err != nil {
		t.Fatalf("GenerateLifeAlchemyTicket: %v", err)
	}
	if gen.MonthKey != "2026-10" || !gen.Redacted {
		t.Fatalf("unexpected generated ticket: %+v", gen)
	}

	// 5. Patch ticket enforces 280-rune local limit & surfaces 422 SENSITIVE_INPUT_BLOCKED without raw diagnostic echo.
	tooLong := strings.Repeat("a", api.MaxLifeAlchemyNoteRunes+1)
	if _, err := cl.UpdateLifeAlchemyTicket(ctx, fs.TenantID, "lt_2026_12", api.UpdateLifeTicketRequest{
		FlippedNote: &tooLong,
	}); !errors.Is(err, api.ErrLifeAlchemyNoteTooLong) {
		t.Fatalf("expected ErrLifeAlchemyNoteTooLong, got %v", err)
	}

	secretNote := "never save sk-live-SUPERSECRET999 here"
	_, err = cl.UpdateLifeAlchemyTicket(ctx, fs.TenantID, "lt_2026_12", api.UpdateLifeTicketRequest{
		FlippedNote: &secretNote,
	})
	var apiErr *api.APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != 422 || apiErr.Code != "SENSITIVE_INPUT_BLOCKED" {
		t.Fatalf("expected 422 SENSITIVE_INPUT_BLOCKED, got %v", err)
	}
	if detail := api.PresentErrorDetail(err); detail != "" {
		t.Fatalf("expected empty detail for SENSITIVE_INPUT_BLOCKED, got %q", detail)
	}
	presented := api.PresentError(err)
	if strings.Contains(presented, "sk-live-") || strings.Contains(presented, "SUPERSECRET999") {
		t.Fatalf("presented error leaked raw secret: %q", presented)
	}

	// Valid patch succeeds and normalizes stamp kind.
	cleanNote := "Quiet mornings changed the pace of the sprint."
	sprout := api.LifeTicketStampSprout
	patched, err := cl.UpdateLifeAlchemyTicket(ctx, fs.TenantID, "lt_2026_12", api.UpdateLifeTicketRequest{
		FlippedNote: &cleanNote,
		StampKind:   &sprout,
	})
	if err != nil {
		t.Fatalf("UpdateLifeAlchemyTicket(valid): %v", err)
	}
	if patched.FlippedNote != cleanNote || patched.StampKind != api.LifeTicketStampSprout {
		t.Fatalf("unexpected patched ticket: %+v", patched)
	}

	// 404 on unknown ticket.
	if _, err := cl.UpdateLifeAlchemyTicket(ctx, fs.TenantID, "lt_missing", api.UpdateLifeTicketRequest{
		FlippedNote: &cleanNote,
	}); !errors.As(err, &apiErr) || apiErr.StatusCode != 404 {
		t.Fatalf("expected 404 for unknown ticket, got %v", err)
	}

	// 6. Flashback action (save_note + skip).
	day := "2026-12-08"
	excerpt := "Walked home without headphones."
	fbResp, err := cl.RecordLifeAlchemyFlashbackAction(ctx, fs.TenantID, api.LifeFlashbackActionRequest{
		SourceRef:     "pocket:2026-09-08",
		Action:        api.LifeFlashbackActionSaveNote,
		FlashbackDate: &day,
		NoteExcerpt:   &excerpt,
	})
	if err != nil {
		t.Fatalf("RecordLifeAlchemyFlashbackAction(save_note): %v", err)
	}
	if !fbResp.SavedToPocket || fbResp.Action != api.LifeFlashbackActionSaveNote {
		t.Fatalf("unexpected flashback response: %+v", fbResp)
	}
	if _, err := cl.RecordLifeAlchemyFlashbackAction(ctx, fs.TenantID, api.LifeFlashbackActionRequest{
		SourceRef: "pocket:2026-09-08",
		Action:    api.LifeFlashbackActionKind("invalid"),
	}); err == nil {
		t.Fatalf("expected invalid flashback action rejection")
	}

	// 7. Undercurrent action (try) and 409 UNDERCURRENT_COLLECTING gate.
	fbNote := "Trying 5-minute notes before 9am."
	ucResp, err := cl.ApplyLifeAlchemyUndercurrentAction(ctx, fs.TenantID, "lue_morning_notes", api.LifeUndercurrentActionRequest{
		Action:       api.LifeUndercurrentActionTry,
		FeedbackNote: &fbNote,
	})
	if err != nil {
		t.Fatalf("ApplyLifeAlchemyUndercurrentAction(try): %v", err)
	}
	if ucResp.Status != api.LifeUndercurrentStatusTrying || ucResp.FeedbackNote != fbNote {
		t.Fatalf("unexpected undercurrent response: %+v", ucResp)
	}

	// Lower evidence days below 14 -> server returns 409 UNDERCURRENT_COLLECTING with empty detail.
	fs.LifeAlchemyState().Undercurrent.EvidenceDays = 9
	fs.LifeAlchemyState().Undercurrent.Experiment.EvidenceDays = 9
	_, err = cl.ApplyLifeAlchemyUndercurrentAction(ctx, fs.TenantID, "lue_morning_notes", api.LifeUndercurrentActionRequest{
		Action: api.LifeUndercurrentActionTry,
	})
	if !errors.As(err, &apiErr) || apiErr.StatusCode != 409 || apiErr.Code != "UNDERCURRENT_COLLECTING" {
		t.Fatalf("expected 409 UNDERCURRENT_COLLECTING, got %v", err)
	}
	if detail := api.PresentErrorDetail(err); detail != "" {
		t.Fatalf("expected empty detail for UNDERCURRENT_COLLECTING, got %q", detail)
	}
}
