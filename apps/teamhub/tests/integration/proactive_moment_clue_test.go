package integration_test

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalpulse"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
)

func momentClueStrPtr(s string) *string { return &s }

func openMomentClueTestPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool, err := pgxpool.New(t.Context(), newIntegrationDatabaseWithoutSkills(t))
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func seedEmptyGuidelineV1(t *testing.T, pool *pgxpool.Pool, owner proactive.Owner) {
	t.Helper()
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO public.proactive_guidelines (
			tenant_id, owner_actor_id, version, rules, deleted_rules, clues, change_note
		) VALUES ($1, $2, 1, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'initial seed')`,
		owner.TenantID, owner.ActorID,
	); err != nil {
		t.Fatalf("seed proactive_guidelines v1: %v", err)
	}
}

func assertContiguousGuidelineVersions(t *testing.T, pool *pgxpool.Pool, owner proactive.Owner, wantStart, wantEnd int) {
	t.Helper()
	rows, err := pool.Query(t.Context(), `
		SELECT version
		FROM public.proactive_guidelines
		WHERE tenant_id = $1 AND owner_actor_id = $2
		ORDER BY version ASC`,
		owner.TenantID, owner.ActorID,
	)
	if err != nil {
		t.Fatalf("list guideline versions: %v", err)
	}
	defer rows.Close()

	var got []int
	for rows.Next() {
		var version int
		if err := rows.Scan(&version); err != nil {
			t.Fatalf("scan guideline version: %v", err)
		}
		got = append(got, version)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate guideline versions: %v", err)
	}

	wantLen := wantEnd - wantStart + 1
	if len(got) != wantLen {
		t.Fatalf("persisted versions=%v (len=%d), want contiguous %d..%d (len=%d)", got, len(got), wantStart, wantEnd, wantLen)
	}
	for i, version := range got {
		if version != wantStart+i {
			t.Fatalf("persisted versions=%v, mismatch at index %d: got %d want %d", got, i, version, wantStart+i)
		}
	}
}

func TestProactiveMomentClueRejectsMalformedInputsWithoutLeakingPGError(t *testing.T) {
	allowParallelIntegrationTest(t)

	pool := openMomentClueTestPool(t)
	svc := proactive.New(pool, nil, nil)
	fixedNow := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	owner := proactive.Owner{TenantID: "ten_clue_bad", ActorID: "act_clue_bad"}
	validClue := proactive.Clue{
		Matter:  "Follow up on quarterly invoice",
		Kind:    "work_failed",
		Leaning: "remind_directly",
	}

	cases := []struct {
		name  string
		owner proactive.Owner
		clue  proactive.Clue
		note  string
	}{
		{
			name:  "nul_in_clue_kind",
			owner: owner,
			clue:  proactive.Clue{Matter: "Follow up on invoice", Kind: "work_failed\x00bad", Leaning: "remind_directly"},
			note:  "clue from Moments feedback",
		},
		{
			name:  "invalid_utf8_in_clue_kind",
			owner: owner,
			clue:  proactive.Clue{Matter: "Follow up on invoice", Kind: "work_" + string([]byte{0xff, 0xfe}), Leaning: "remind_directly"},
			note:  "clue from Moments feedback",
		},
		{
			name:  "nul_in_clue_time",
			owner: owner,
			clue:  proactive.Clue{Matter: "Follow up on invoice", Kind: "work_failed", Time: momentClueStrPtr("morning\x00"), Leaning: "remind_directly"},
			note:  "clue from Moments feedback",
		},
		{
			name:  "invalid_utf8_in_clue_time",
			owner: owner,
			clue:  proactive.Clue{Matter: "Follow up on invoice", Kind: "work_failed", Time: momentClueStrPtr("morning" + string([]byte{0xff, 0xfe})), Leaning: "remind_directly"},
			note:  "clue from Moments feedback",
		},
		{
			name:  "nul_in_change_note",
			owner: owner,
			clue:  validClue,
			note:  "feedback\x00note",
		},
		{
			name:  "invalid_utf8_in_change_note",
			owner: owner,
			clue:  validClue,
			note:  "feedback" + string([]byte{0xff, 0xfe}),
		},
		{
			name:  "overlong_ascii_change_note_4001",
			owner: owner,
			clue:  validClue,
			note:  strings.Repeat("a", 4001),
		},
		{
			name:  "overlong_3byte_change_note_4001",
			owner: owner,
			clue:  validClue,
			note:  strings.Repeat("\u4e2d", 4001),
		},
		{
			name:  "overlong_4byte_emoji_change_note_4001",
			owner: owner,
			clue:  validClue,
			note:  strings.Repeat("\U0001f680", 4001),
		},
		{
			name:  "nul_in_owner_tenant",
			owner: proactive.Owner{TenantID: "ten_\x00bad", ActorID: "act_clue_bad"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_in_owner_tenant",
			owner: proactive.Owner{TenantID: "ten_" + string([]byte{0xff, 0xfe}), ActorID: "act_clue_bad"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "nul_in_owner_actor",
			owner: proactive.Owner{TenantID: "ten_clue_bad", ActorID: "act_\x00bad"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "invalid_utf8_in_owner_actor",
			owner: proactive.Owner{TenantID: "ten_clue_bad", ActorID: "act_" + string([]byte{0xff, 0xfe})},
			clue:  validClue,
			note:  "clean note",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.RecordMomentClue(t.Context(), tc.owner, tc.clue, tc.note)
			if !errors.Is(err, proactive.ErrInvalidRule) {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) {
					t.Fatalf("case %s leaked PostgreSQL SQLSTATE %s (%s): %v", tc.name, pgErr.Code, pgErr.ConstraintName, err)
				}
				t.Fatalf("case %s err=%v, want ErrInvalidRule", tc.name, err)
			}
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) {
				t.Fatalf("case %s wrapped raw PgError SQLSTATE %s", tc.name, pgErr.Code)
			}
		})
	}

	var count int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM public.proactive_guidelines WHERE tenant_id = $1`, owner.TenantID).Scan(&count); err != nil {
		t.Fatalf("count proactive_guidelines: %v", err)
	}
	if count != 0 {
		t.Fatalf("expected 0 rows written for invalid inputs, got %d", count)
	}
}

func TestProactiveMomentClueValidBoundariesAndNormalization(t *testing.T) {
	allowParallelIntegrationTest(t)

	pool := openMomentClueTestPool(t)
	svc := proactive.New(pool, nil, nil)
	fixedNow := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	owner := proactive.Owner{TenantID: "ten_clue_bound", ActorID: "act_clue_bound"}

	ascii4000 := strings.Repeat("a", 4000)
	saved, err := svc.RecordMomentClue(t.Context(), owner, proactive.Clue{
		Matter:  "ASCII boundary note",
		Kind:    "   \t\n  ",
		Time:    momentClueStrPtr("   "),
		Leaning: "stay_silent",
	}, ascii4000)
	if err != nil {
		t.Fatalf("4000-rune ASCII changeNote failed: %v", err)
	}
	if saved.Kind != "moments" || saved.Time != nil || saved.Seen != 1 || saved.LastSeen != "2026-12-28" {
		t.Fatalf("unexpected normalized clue: %+v", saved)
	}

	savedAgain, err := svc.RecordMomentClue(t.Context(), owner, proactive.Clue{
		Matter:  "ASCII boundary note",
		Kind:    "",
		Leaning: "track_for_follow_up",
	}, "")
	if err != nil {
		t.Fatalf("repeat whitespace/empty kind failed: %v", err)
	}
	if savedAgain.Kind != "moments" || savedAgain.Seen != 2 || savedAgain.Leaning != "track_for_follow_up" {
		t.Fatalf("unexpected updated clue: %+v", savedAgain)
	}

	// 4000-rune 3-byte UTF-8 note (12,000 bytes, 4,000 PG characters) must persist.
	multibyte4000 := strings.Repeat("\u4e2d", 4000)
	savedMB, err := svc.RecordMomentClue(t.Context(), owner, proactive.Clue{
		Matter:  "Multibyte boundary note",
		Kind:    "  meeting_digest  ",
		Time:    momentClueStrPtr("  weekday mornings  "),
		Leaning: "remind_directly",
	}, multibyte4000)
	if err != nil {
		t.Fatalf("4000-rune 3-byte changeNote failed: %v", err)
	}
	if savedMB.Kind != "meeting_digest" || savedMB.Time == nil || *savedMB.Time != "weekday mornings" {
		t.Fatalf("unexpected multibyte clue: %+v", savedMB)
	}

	// 4000-rune 4-byte emoji note (16,000 bytes, 4,000 PG characters) must persist.
	emoji4000 := strings.Repeat("\U0001f680", 4000)
	longTime := strings.Repeat("t", 60)
	savedEmoji, err := svc.RecordMomentClue(t.Context(), owner, proactive.Clue{
		Matter:  strings.Repeat("m", 140),
		Kind:    strings.Repeat("k", 80),
		Time:    &longTime,
		Leaning: "remind_directly",
	}, emoji4000)
	if err != nil {
		t.Fatalf("4000-rune 4-byte emoji changeNote failed: %v", err)
	}
	if utf8.RuneCountInString(savedEmoji.Matter) != 120 || utf8.RuneCountInString(savedEmoji.Kind) != 60 ||
		savedEmoji.Time == nil || utf8.RuneCountInString(*savedEmoji.Time) != 40 {
		t.Fatalf("unexpected truncated fields: matter=%d kind=%d time=%v",
			utf8.RuneCountInString(savedEmoji.Matter), utf8.RuneCountInString(savedEmoji.Kind), savedEmoji.Time)
	}

	var storedNote string
	if err := pool.QueryRow(t.Context(), `
		SELECT change_note
		FROM public.proactive_guidelines
		WHERE tenant_id = $1 AND owner_actor_id = $2
		ORDER BY version DESC
		LIMIT 1`,
		owner.TenantID, owner.ActorID,
	).Scan(&storedNote); err != nil {
		t.Fatalf("read latest change_note: %v", err)
	}
	if storedNote != emoji4000 {
		t.Fatalf("stored emoji change_note=%d runes, want 4000", utf8.RuneCountInString(storedNote))
	}
	assertContiguousGuidelineVersions(t, pool, owner, 2, 5)
}

func TestProactiveMomentClueBlocksBehindGuidelineAdvisoryLock(t *testing.T) {
	allowParallelIntegrationTest(t)

	pool := openMomentClueTestPool(t)
	svc := proactive.New(pool, nil, nil)
	fixedNow := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	owner := proactive.Owner{TenantID: "ten_clue_lock", ActorID: "act_clue_lock"}
	seedEmptyGuidelineV1(t, pool, owner)

	holderTx, err := pool.Begin(t.Context())
	if err != nil {
		t.Fatalf("begin holder tx: %v", err)
	}
	defer func() { _ = holderTx.Rollback(t.Context()) }()

	var holderPID int32
	if err := holderTx.QueryRow(t.Context(), `SELECT pg_backend_pid()`).Scan(&holderPID); err != nil {
		t.Fatalf("query holder pid: %v", err)
	}
	if _, err := holderTx.Exec(t.Context(),
		`SELECT pg_advisory_xact_lock(hashtextextended('proactive-guidelines|' || $1 || '|' || $2, 0))`,
		owner.TenantID, owner.ActorID,
	); err != nil {
		t.Fatalf("acquire advisory lock in holder tx: %v", err)
	}

	type clueOutcome struct {
		clue proactive.Clue
		err  error
	}
	done := make(chan clueOutcome, 1)
	go func() {
		saved, callErr := svc.RecordMomentClue(t.Context(), owner, proactive.Clue{
			Matter:  "Blocked behind advisory lock",
			Kind:    "work_failed",
			Leaning: "remind_directly",
		}, "lock contention test")
		done <- clueOutcome{clue: saved, err: callErr}
	}()

	// Wait until PostgreSQL confirms RecordMomentClue is queued on the exact
	// advisory lock held by holderTx inside this isolated database.
	waitDeadline := time.Now().Add(30 * time.Second)
	observedWaiter := false
	for time.Now().Before(waitDeadline) {
		var waiting int
		err := pool.QueryRow(t.Context(), `
			SELECT count(*)
			FROM pg_locks w
			JOIN pg_locks h
			  ON h.database = w.database
			 AND h.locktype = w.locktype
			 AND h.classid = w.classid
			 AND h.objid = w.objid
			 AND h.objsubid = w.objsubid
			WHERE w.database = (SELECT oid FROM pg_database WHERE datname = current_database())
			  AND w.locktype = 'advisory'
			  AND NOT w.granted
			  AND h.granted
			  AND h.pid = $1`,
			holderPID,
		).Scan(&waiting)
		if err != nil {
			t.Fatalf("query advisory lock waiter: %v", err)
		}
		if waiting >= 1 {
			observedWaiter = true
			break
		}
		select {
		case res := <-done:
			t.Fatalf("RecordMomentClue completed while advisory lock was held: %+v", res)
		case <-time.After(15 * time.Millisecond):
		}
	}
	if !observedWaiter {
		t.Fatalf("RecordMomentClue did not wait on the owner advisory lock")
	}

	// Keep the lock held for a short window and verify RecordMomentClue remains blocked.
	select {
	case res := <-done:
		t.Fatalf("RecordMomentClue unblocked prematurely while advisory lock was still held: %+v", res)
	case <-time.After(150 * time.Millisecond):
	}

	if err := holderTx.Commit(t.Context()); err != nil {
		t.Fatalf("commit holder tx to release advisory lock: %v", err)
	}

	select {
	case res := <-done:
		if res.err != nil {
			t.Fatalf("RecordMomentClue after lock release failed: %v", res.err)
		}
		if res.clue.Seen != 1 || res.clue.Matter != "Blocked behind advisory lock" {
			t.Fatalf("unexpected clue after lock release: %+v", res.clue)
		}
	case <-time.After(30 * time.Second):
		t.Fatalf("RecordMomentClue stayed blocked after advisory lock release")
	}

	assertContiguousGuidelineVersions(t, pool, owner, 1, 2)
}

func TestProactiveMomentClueConcurrentSameOwnerSerialized(t *testing.T) {
	allowParallelIntegrationTest(t)

	pool := openMomentClueTestPool(t)
	svc := proactive.New(pool, nil, nil)
	fixedNow := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	t.Run("8_concurrent_same_clue_no_23505_or_lost_counts", func(t *testing.T) {
		owner := proactive.Owner{TenantID: "ten_conc_same", ActorID: "act_conc_same"}
		seedEmptyGuidelineV1(t, pool, owner)
		const workers = 8
		start := make(chan struct{})
		errs := make([]error, workers)
		var wg sync.WaitGroup
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, errs[idx] = svc.RecordMomentClue(t.Context(), owner, proactive.Clue{
					Matter:  "Shared release blocker",
					Kind:    "work_failed",
					Leaning: "remind_directly",
				}, fmt.Sprintf("concurrent click %d", idx))
			}(i)
		}
		close(start)
		wg.Wait()

		for i, err := range errs {
			if err != nil {
				t.Errorf("worker %d failed: %v", i, err)
			}
		}
		if t.Failed() {
			t.FailNow()
		}

		book, err := svc.Rules(t.Context(), owner)
		if err != nil {
			t.Fatalf("Rules: %v", err)
		}
		if book.Version != 1+workers {
			t.Fatalf("book.Version=%d, want %d", book.Version, 1+workers)
		}
		if len(book.Clues) != 1 || book.Clues[0].Seen != workers {
			t.Fatalf("clues=%+v, want 1 clue with Seen=%d", book.Clues, workers)
		}
		assertContiguousGuidelineVersions(t, pool, owner, 1, 1+workers)
	})

	t.Run("16_concurrent_distinct_clues_all_preserved", func(t *testing.T) {
		owner := proactive.Owner{TenantID: "ten_conc_dist", ActorID: "act_conc_dist"}
		const workers = 16
		start := make(chan struct{})
		errs := make([]error, workers)
		var wg sync.WaitGroup
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, errs[idx] = svc.RecordMomentClue(t.Context(), owner, proactive.Clue{
					Matter:  fmt.Sprintf("Distinct matter %02d", idx),
					Kind:    "work_completed",
					Leaning: "track_for_follow_up",
				}, fmt.Sprintf("distinct click %d", idx))
			}(i)
		}
		close(start)
		wg.Wait()

		for i, err := range errs {
			if err != nil {
				t.Errorf("worker %d failed: %v", i, err)
			}
		}
		if t.Failed() {
			t.FailNow()
		}

		book, err := svc.Rules(t.Context(), owner)
		if err != nil {
			t.Fatalf("Rules: %v", err)
		}
		if book.Version != 1+workers {
			t.Fatalf("book.Version=%d, want %d", book.Version, 1+workers)
		}
		if len(book.Clues) != workers {
			t.Fatalf("len(book.Clues)=%d, want %d", len(book.Clues), workers)
		}
		seenMatters := make(map[string]int, len(book.Clues))
		for _, c := range book.Clues {
			seenMatters[c.Matter] = c.Seen
		}
		for i := range workers {
			want := fmt.Sprintf("Distinct matter %02d", i)
			if seenMatters[want] != 1 {
				t.Fatalf("missing or corrupted clue %q: seen=%d", want, seenMatters[want])
			}
		}
		assertContiguousGuidelineVersions(t, pool, owner, 2, 1+workers)
	})
}

func TestProactiveMomentClueConcurrentWithUpsertHumanRule(t *testing.T) {
	allowParallelIntegrationTest(t)

	pool := openMomentClueTestPool(t)
	svc := proactive.New(pool, nil, nil)
	fixedNow := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	owner := proactive.Owner{TenantID: "ten_conc_mix", ActorID: "act_conc_mix"}
	seedEmptyGuidelineV1(t, pool, owner)

	const clueWorkers = 8
	const ruleWorkers = 8
	start := make(chan struct{})
	clueErrs := make([]error, clueWorkers)
	ruleErrs := make([]error, ruleWorkers)
	var wg sync.WaitGroup

	for i := range clueWorkers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			_, clueErrs[idx] = svc.RecordMomentClue(t.Context(), owner, proactive.Clue{
				Matter:  fmt.Sprintf("Mixed clue %02d", idx),
				Kind:    "goal_drift",
				Leaning: "stay_silent",
			}, fmt.Sprintf("mixed clue %d", idx))
		}(i)
	}
	for i := range ruleWorkers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			_, ruleErrs[idx] = svc.UpsertHumanRuleReplacing(
				t.Context(),
				owner,
				"",
				fmt.Sprintf("Mixed human rule %02d", idx),
				fmt.Sprintf("mixed rule %d", idx),
			)
		}(i)
	}

	close(start)
	wg.Wait()

	for i, err := range clueErrs {
		if err != nil {
			t.Errorf("clue worker %d failed: %v", i, err)
		}
	}
	for i, err := range ruleErrs {
		if err != nil {
			t.Errorf("rule worker %d failed: %v", i, err)
		}
	}
	if t.Failed() {
		t.FailNow()
	}

	book, err := svc.Rules(t.Context(), owner)
	if err != nil {
		t.Fatalf("Rules: %v", err)
	}
	wantVersion := 1 + clueWorkers + ruleWorkers
	if book.Version != wantVersion {
		t.Fatalf("book.Version=%d, want %d", book.Version, wantVersion)
	}
	if len(book.Clues) != clueWorkers {
		t.Fatalf("len(book.Clues)=%d, want %d", len(book.Clues), clueWorkers)
	}
	if len(book.Rules) != ruleWorkers {
		t.Fatalf("len(book.Rules)=%d, want %d", len(book.Rules), ruleWorkers)
	}

	gotClues := make(map[string]bool, len(book.Clues))
	for _, c := range book.Clues {
		gotClues[c.Matter] = true
	}
	for i := range clueWorkers {
		want := fmt.Sprintf("Mixed clue %02d", i)
		if !gotClues[want] {
			t.Fatalf("missing clue %q after mixed concurrent writes", want)
		}
	}
	gotRules := make(map[string]bool, len(book.Rules))
	for _, r := range book.Rules {
		gotRules[r.Text] = true
	}
	for i := range ruleWorkers {
		want := fmt.Sprintf("Mixed human rule %02d", i)
		if !gotRules[want] {
			t.Fatalf("missing rule %q after mixed concurrent writes", want)
		}
	}
	assertContiguousGuidelineVersions(t, pool, owner, 1, wantVersion)
}

func TestProactiveMomentCluePersonalPulseFeedbackSanitizesMalformedKind(t *testing.T) {
	allowParallelIntegrationTest(t)

	pool := openMomentClueTestPool(t)
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	tenantID := "ten_pulse_kind"
	actorID := "act_pulse_kind"
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO public.accounts (id, email, password_hash, generation_language)
		VALUES ('acc_pulse_kind', 'acc_pulse_kind@example.com', 'x', 'en')`,
	); err != nil {
		t.Fatalf("seed pulse account: %v", err)
	}
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO public.actors (id, tenant_id, kind, display_name, account_id)
		VALUES ($1, $2, 'human', 'Pulse Owner', 'acc_pulse_kind')`,
		actorID, tenantID,
	); err != nil {
		t.Fatalf("seed pulse actor: %v", err)
	}

	proactiveSvc := proactive.New(pool, nil, nil)
	proactiveSvc.SetClock(func() time.Time { return now })
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	pulseSvc := personalpulse.NewService(pool, proactiveSvc, nil, nil, logger)

	cases := []struct {
		momentKey  string
		momentKind string
		subject    string
		wantKind   string
	}{
		{
			momentKey:  "work_failed:wi_123",
			momentKind: "work_failed\x00bad",
			subject:    "Quarterly billing sync",
			wantKind:   "work_failed",
		},
		{
			momentKey:  "idea_spark:idea_7",
			momentKind: "bad_" + string([]byte{0xff, 0xfe}),
			subject:    "Cache warmup note",
			wantKind:   "idea_spark",
		},
		{
			momentKey:  "plain_no_colon",
			momentKind: "bad\x07ctrl",
			subject:    "Daily reflection",
			wantKind:   "moment",
		},
	}

	for _, tc := range cases {
		res, err := pulseSvc.RecordMomentFeedback(t.Context(), tenantID, actorID, personalpulse.RecordMomentFeedbackInput{
			MomentKey:    tc.momentKey,
			Action:       "tell_sooner",
			SubjectTitle: tc.subject,
			MomentKind:   tc.momentKind,
		})
		if err != nil {
			t.Fatalf("RecordMomentFeedback(%q) failed: %v", tc.momentKey, err)
		}
		if !res.RecordedClue {
			t.Fatalf("RecordMomentFeedback(%q) expected RecordedClue=true", tc.momentKey)
		}
	}

	owner := proactive.Owner{TenantID: tenantID, ActorID: actorID}
	book, err := proactiveSvc.Rules(t.Context(), owner)
	if err != nil {
		t.Fatalf("proactive.Rules: %v", err)
	}
	if len(book.Clues) != len(cases) {
		t.Fatalf("len(book.Clues)=%d, want %d (%+v)", len(book.Clues), len(cases), book.Clues)
	}
	byMatter := make(map[string]string, len(book.Clues))
	for _, c := range book.Clues {
		byMatter[c.Matter] = c.Kind
	}
	for _, tc := range cases {
		if gotKind := byMatter[tc.subject]; gotKind != tc.wantKind {
			t.Fatalf("clue %q kind=%q, want %q", tc.subject, gotKind, tc.wantKind)
		}
	}
	assertContiguousGuidelineVersions(t, pool, owner, 2, 1+len(cases))
}
