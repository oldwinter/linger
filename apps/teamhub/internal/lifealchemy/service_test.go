package lifealchemy

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	openapi_types "github.com/oapi-codegen/runtime/types"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestScrubPermanentStripsSecretsPathsAndPIIWithoutRestoring(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		raw       string
		forbidden []string
		wantToken string
	}{
		{
			name:      "openai and github tokens",
			raw:       "Rotated sk-proj-abcd1234EFGH5678ijkl and ghp_0123456789abcdef0123456789ABCDEF today.",
			forbidden: []string{"sk-proj-", "abcd1234", "ghp_", "0123456789abcdef"},
			wantToken: "[redacted]",
		},
		{
			name:      "anthropic aws and huggingface keys",
			raw:       "Keys: sk-ant-api03-secretvalue12345 AKIAIOSFODNN7EXAMPLE hf_AbCdEfGhIjKlMnOpQrSt",
			forbidden: []string{"sk-ant-", "AKIAIOSFODNN7EXAMPLE", "hf_AbCdEf"},
			wantToken: "[redacted]",
		},
		{
			name:      "pem private key block",
			raw:       "Note before -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY----- after.",
			forbidden: []string{"BEGIN RSA PRIVATE KEY", "MIIEowIBAAKCAQEA"},
			wantToken: "[redacted]",
		},
		{
			name:      "jwt and credential url",
			raw:       "Called https://admin:supersecret@db.internal:5432/prod with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sigValue999",
			forbidden: []string{"supersecret", "eyJhbGci", "sigValue999"},
			wantToken: "[redacted]",
		},
		{
			name:      "macos linux home windows and file url paths",
			raw:       "Opened /Users/alice/secret/budget.xlsx ~/Documents/tax.pdf /etc/shadow C:\\Users\\alice\\keys.txt file:///tmp/dump.log ./local/env.json",
			forbidden: []string{"/Users/alice", "~/Documents", "/etc/shadow", `C:\Users\alice`, "file:///tmp", "./local/env.json"},
			wantToken: "[path]",
		},
		{
			name:      "email ip and phone",
			raw:       "Pinged alice@acme.org on 10.24.0.8:8443 or +86 13812345678 after standup.",
			forbidden: []string{"alice@acme.org", "10.24.0.8", "13812345678"},
			wantToken: "[email]",
		},
		{
			name:      "auth header and key value password",
			raw:       "Header Authorization: Bearer abcdef1234567890 and db_password=TopSecretValue!",
			forbidden: []string{"abcdef1234567890", "TopSecretValue"},
			wantToken: "[redacted]",
		},
		{
			name:      "long hex token and bidi override",
			raw:       "Digest \u202e0123456789abcdef0123456789abcdef9999\u202c checked.",
			forbidden: []string{"0123456789abcdef0123456789abcdef", "\u202e", "\u202c"},
			wantToken: "[redacted]",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, count := ScrubPermanent(tc.raw, 280)
			if count == 0 {
				t.Fatalf("expected non-zero scrub count for %q, got 0 (output=%q)", tc.raw, got)
			}
			for _, bad := range tc.forbidden {
				if strings.Contains(got, bad) {
					t.Fatalf("output %q still contains forbidden substring %q", got, bad)
				}
			}
			if !strings.Contains(got, tc.wantToken) && got != tokenRedacted {
				t.Fatalf("output %q expected marker %q or %q", got, tc.wantToken, tokenRedacted)
			}
			// Re-verify projectText with redact=false NEVER restores secrets/paths.
			unredacted, _ := projectText(tc.raw, 280, false)
			for _, bad := range tc.forbidden {
				if strings.Contains(unredacted, bad) {
					t.Fatalf("redact=false leaked forbidden substring %q in %q", bad, unredacted)
				}
			}
		})
	}
}

func TestRedactForShareMasksEditorialIdentifiers(t *testing.T) {
	t.Parallel()

	raw := `Met @alice about "Project Aurora" on https://app.example.com/q4 (PR #516, $120.50, ` + "`deploy_key`" + `, ref 987654).`
	got, count := RedactForShare(raw, 240)
	if count < 5 {
		t.Fatalf("expected at least 5 masked spans, got %d (%q)", count, got)
	}
	for _, leak := range []string{"@alice", "Project Aurora", "app.example.com", "PR #516", "$120.50", "deploy_key", "987654"} {
		if strings.Contains(got, leak) {
			t.Fatalf("RedactForShare leaked %q in %q", leak, got)
		}
	}
	if strings.Contains(got, "$0.00") {
		t.Fatalf("unexpected $0.00 in %q", got)
	}
}

func TestValidateAndScrubUserTextRejectsSecretsAndScrubsPaths(t *testing.T) {
	t.Parallel()

	if _, err := ValidateAndScrubUserText("My key is sk-proj-1234567890abcdefghij", MaxFlippedNoteRunes); !errors.Is(err, ErrSensitiveInput) {
		t.Fatalf("expected ErrSensitiveInput for OpenAI key, got %v", err)
	}
	if _, err := ValidateAndScrubUserText("ghp_0123456789abcdef0123456789ABCDEF", MaxFlippedNoteRunes); !errors.Is(err, ErrSensitiveInput) {
		t.Fatalf("expected ErrSensitiveInput for GitHub token, got %v", err)
	}
	if _, err := ValidateAndScrubUserText("bad\x00note", MaxFlippedNoteRunes); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for NUL byte, got %v", err)
	}
	if _, err := ValidateAndScrubUserText(strings.Repeat("a", MaxFlippedNoteRunes+1), MaxFlippedNoteRunes); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for overlong note, got %v", err)
	}

	cleaned, err := ValidateAndScrubUserText("Kept notes in /Users/alice/journal.md and mailed bob@acme.org.", MaxFlippedNoteRunes)
	if err != nil {
		t.Fatalf("unexpected error for benign text with path: %v", err)
	}
	if strings.Contains(cleaned, "/Users/alice") || strings.Contains(cleaned, "bob@acme.org") {
		t.Fatalf("path or email survived ValidateAndScrubUserText: %q", cleaned)
	}
}

func TestCompileMonthlyTicketAndDefenseInDepthReadProjection(t *testing.T) {
	t.Parallel()

	d1 := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	d2 := time.Date(2026, 12, 5, 16, 0, 0, 0, time.UTC)
	d3 := time.Date(2026, 12, 6, 9, 0, 0, 0, time.UTC)

	compiled := compileMonthlyTicket(
		"2026-12",
		[]store.ListPocketNotesInDateRangeRow{
			{
				NoteDate: pgtype.Date{Time: d2, Valid: true},
				Body:     "# Margin\n- Trimmed /Users/cdd/secrets.env and rotated sk-proj-secret1234567890 for @sam.",
			},
		},
		[]store.ListOwnerWorkItemsInRangeRow{
			{
				ID:         "wi_1",
				Title:      `Shipped "Quiet Archive" PR #516`,
				State:      "resolved",
				Resolution: pgtype.Text{String: "completed", Valid: true},
				UpdatedAt:  pgtype.Timestamptz{Time: d3, Valid: true},
			},
			{
				ID:        "wi_open",
				Title:     "Still open task",
				State:     "open",
				UpdatedAt: pgtype.Timestamptz{Time: d1, Valid: true},
			},
		},
		[]store.ListOwnerTrackingItemsInRangeRow{
			{
				ID:         "ti_1",
				Kind:       "todo",
				Content:    "Send summary to ops@example.com",
				Status:     "done",
				SourceDate: pgtype.Date{Time: d1, Valid: true},
			},
		},
		[]store.ListOwnerFinalizedMeetingsInRangeRow{
			{
				ID:        "cap_1",
				RoomID:    "room_1",
				CreatedAt: pgtype.Timestamptz{Time: d2, Valid: true},
				Title:     "Weekly design sync",
			},
		},
		[]memoryclient.MemoryEntry{
			{
				Id:      "mem_1",
				Kind:    "daily",
				Date:    &openapi_types.Date{Time: d3},
				Summary: "Wrapped two releases without late alerts.",
			},
		},
		nil,
	)

	if compiled.Stats.ActiveDays != 3 {
		t.Fatalf("ActiveDays=%d want 3", compiled.Stats.ActiveDays)
	}
	if compiled.Stats.TasksResolved != 1 || compiled.Stats.TrackingDone != 1 || compiled.Stats.PocketNotes != 1 || compiled.Stats.Meetings != 1 || compiled.Stats.DailyReports != 1 {
		t.Fatalf("unexpected stats: %+v", compiled.Stats)
	}
	if compiled.RedactionCount == 0 {
		t.Fatal("expected positive RedactionCount")
	}

	// Verify BOTH stored plain highlights AND redacted highlights are free of secrets/paths/emails.
	for _, h := range compiled.Highlights {
		for _, bad := range []string{"/Users/cdd", "sk-proj-", "ops@example.com"} {
			if strings.Contains(h.Text, bad) {
				t.Fatalf("stored plain highlight leaked %q: %q", bad, h.Text)
			}
		}
	}
	for _, h := range compiled.RedactedHighlights {
		for _, bad := range []string{"@sam", "Quiet Archive", "PR #516", "/Users/cdd", "sk-proj-"} {
			if strings.Contains(h.Text, bad) {
				t.Fatalf("stored redacted highlight leaked %q: %q", bad, h.Text)
			}
		}
	}

	// Verify ticketFromRow re-scrubs even if a row contained legacy tainted data.
	tainted, _ := json.Marshal([]Highlight{{ID: "h1", Text: "Old /Users/root/key.pem ghp_1234567890abcdef1234567890ABCDEF", SourceKind: SourcePocketNote, SourceDate: "2026-12-01"}})
	statsRaw, _ := json.Marshal(compiled.Stats)
	row := store.LifeTicket{
		ID:                     "lt_1",
		TenantID:               "ten_1",
		OwnerActorID:           "act_1",
		MonthKey:               "2026-12",
		SerialNo:               "LX-202612-03",
		Title:                  "Steady closure · 2026-12",
		RedactedTitle:          "Month receipt · 2026-12",
		StampKind:              StampPaper,
		StatsJson:              statsRaw,
		HighlightsJson:         tainted,
		RedactedHighlightsJson: tainted,
		SourceRefsJson:         []byte("[]"),
	}
	unredacted := ticketFromRow(row, false)
	if strings.Contains(unredacted.Highlights[0].Text, "/Users/root") || strings.Contains(unredacted.Highlights[0].Text, "ghp_") {
		t.Fatalf("ticketFromRow(redact=false) leaked secret/path: %q", unredacted.Highlights[0].Text)
	}
}

func TestPickBestFlashbackDistanceOrderAndDefaultRedaction(t *testing.T) {
	t.Parallel()

	ref := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)

	// Too recent (<14 days) must yield nil.
	if got := pickBestFlashback([]flashbackCandidate{
		{SourceRef: "pocket_note:2026-12-01", SourceKind: SourcePocketNote, Date: ref.AddDate(0, 0, -6), RawExcerpt: "Recent note"},
	}, ref, true); got != nil {
		t.Fatalf("expected nil for <14 day candidate, got %+v", got)
	}

	cands := []flashbackCandidate{
		{SourceRef: "pocket_note:2026-11-20", SourceKind: SourcePocketNote, Date: ref.AddDate(0, 0, -17), RawExcerpt: "Two weeks note"},
		{SourceRef: "pocket_note:2026-11-07", SourceKind: SourcePocketNote, Date: ref.AddDate(0, 0, -30), RawExcerpt: "One month note with @bob and /Users/bob/a.txt"},
		{SourceRef: "pocket_note:2025-12-08", SourceKind: SourcePocketNote, Date: ref.AddDate(0, 0, -364), RawExcerpt: "Last winter note with @alice and sk-proj-secret1234567890 at /Users/alice/plan.md"},
	}

	redacted := pickBestFlashback(cands, ref, true)
	if redacted == nil || redacted.DistanceKind != DistanceOneYear {
		t.Fatalf("expected one_year pick, got %+v", redacted)
	}
	if strings.Contains(redacted.Excerpt, "@alice") || strings.Contains(redacted.Excerpt, "sk-proj-") || strings.Contains(redacted.Excerpt, "/Users/alice") {
		t.Fatalf("redacted flashback leaked data: %q", redacted.Excerpt)
	}

	unredacted := pickBestFlashback(cands, ref, false)
	if unredacted == nil {
		t.Fatal("expected unredacted flashback")
	}
	if strings.Contains(unredacted.Excerpt, "sk-proj-") || strings.Contains(unredacted.Excerpt, "/Users/alice") {
		t.Fatalf("unredacted flashback MUST still strip secrets and paths: %q", unredacted.Excerpt)
	}
	if !strings.Contains(unredacted.Excerpt, "@alice") {
		t.Fatalf("expected editorial mention kept when redact=false: %q", unredacted.Excerpt)
	}
}

func TestSelectUndercurrentSummaryRespects14DayQuietGate(t *testing.T) {
	t.Parallel()

	surfacedRow := store.LifeUndercurrentExperiment{
		ID:           "lue_1",
		TenantID:     "ten_1",
		OwnerActorID: "act_1",
		PatternKey:   "weekly_rhythm_peak",
		Title:        "Tuesdays carry the densest trace",
		Hypothesis:   "Calm observation.",
		EvidenceDays: 14,
		RequiredDays: 14,
		Status:       StatusSurfaced,
		SignalJson:   []byte(`{"metric":"weekday_share","required_days":14,"evidence_days":14}`),
	}

	// Strictly stays collecting at 13 days.
	collectingRow := surfacedRow
	collectingRow.EvidenceDays = 13
	collectingRow.Status = StatusCollecting
	sub14 := selectUndercurrentSummary([]store.LifeUndercurrentExperiment{collectingRow}, 13)
	if sub14.Status != StatusCollecting || sub14.EvidenceDays != 13 || sub14.Experiment != nil {
		t.Fatalf("expected collecting without experiment at 13 days, got %+v", sub14)
	}

	// Surfaces cleanly at 14 days.
	ready := selectUndercurrentSummary([]store.LifeUndercurrentExperiment{surfacedRow}, 14)
	if ready.Status != StatusSurfaced || ready.Experiment == nil || ready.Experiment.ID != "lue_1" {
		t.Fatalf("expected surfaced experiment at 14 days, got %+v", ready)
	}

	// Muted suppresses card silently without errors or nagging, while exposing
	// MutedExperimentID so cross-device restore works without local cache.
	mutedRow := surfacedRow
	mutedRow.Status = StatusMuted
	muted := selectUndercurrentSummary([]store.LifeUndercurrentExperiment{mutedRow}, 20)
	if muted.Status != StatusMuted || muted.Experiment != nil || muted.MutedExperimentID != "lue_1" {
		t.Fatalf("expected muted with nil experiment and MutedExperimentID=lue_1, got %+v", muted)
	}

	// Muted before reaching 14 evidence days still preserves muted state and ID.
	earlyMutedRow := collectingRow
	earlyMutedRow.EvidenceDays = 9
	earlyMutedRow.Status = StatusMuted
	earlyMuted := selectUndercurrentSummary([]store.LifeUndercurrentExperiment{earlyMutedRow}, 9)
	if earlyMuted.Status != StatusMuted || earlyMuted.Experiment != nil || earlyMuted.MutedExperimentID != "lue_1" {
		t.Fatalf("expected early muted with nil experiment and MutedExperimentID=lue_1, got %+v", earlyMuted)
	}

	// Trying beats surfaced.
	tryingRow := surfacedRow
	tryingRow.ID = "lue_2"
	tryingRow.Status = StatusTrying
	trying := selectUndercurrentSummary([]store.LifeUndercurrentExperiment{surfacedRow, tryingRow}, 16)
	if trying.Status != StatusTrying || trying.Experiment == nil || trying.Experiment.ID != "lue_2" {
		t.Fatalf("expected trying experiment prioritized, got %+v", trying)
	}
}

func TestResolveUndercurrentActionTarget(t *testing.T) {
	t.Parallel()

	cases := []struct {
		action string
		want   string
	}{
		{action: UndercurrentActionTry, want: StatusTrying},
		{action: UndercurrentActionDismiss, want: StatusDismissed},
		{action: UndercurrentActionMute, want: StatusMuted},
		{action: UndercurrentActionUnmute, want: UndercurrentActionUnmute},
	}

	for _, tc := range cases {
		got, err := resolveUndercurrentActionTarget(tc.action)
		if err != nil || got != tc.want {
			t.Fatalf("resolveUndercurrentActionTarget(%q) = (%q, %v), want (%q, nil)", tc.action, got, err, tc.want)
		}
	}

	if _, err := resolveUndercurrentActionTarget("unknown"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for unknown action, got %v", err)
	}
}

func TestResolveMonthRangeValidation(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 7, 15, 0, 0, 0, time.UTC)

	mk, start, end, err := resolveMonthRange("", now)
	if err != nil || mk != "2026-12" || start.Month() != time.December || end.Year() != 2027 {
		t.Fatalf("default month mismatch: %q %v %v %v", mk, start, end, err)
	}
	if _, _, _, err := resolveMonthRange("2027-01", now); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected future month rejected, got %v", err)
	}
	if _, _, _, err := resolveMonthRange("2020-01", now); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ancient month rejected, got %v", err)
	}
	if _, _, _, err := resolveMonthRange("2026-13", now); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected invalid month 13 rejected, got %v", err)
	}
	if _, _, _, err := resolveMonthRange("not-a-month", now); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected malformed month rejected, got %v", err)
	}
}

func TestBuildSampleTicketIsZeroPrivacyAndClean(t *testing.T) {
	t.Parallel()

	sample := BuildSampleTicket("ten_1", "act_1", time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC))
	if !sample.IsSample || !sample.Redacted || sample.MonthKey != "2026-12" {
		t.Fatalf("unexpected sample metadata: %+v", sample)
	}
	if strings.Contains(sample.Subtitle, "!") || strings.Contains(sample.Title, "!") || strings.Contains(sample.FlippedNote, "!") {
		t.Fatal("sample copy must not contain exclamation marks")
	}
	if strings.Contains(sample.Subtitle, "$0.00") {
		t.Fatal("sample copy must not contain $0.00")
	}
}
