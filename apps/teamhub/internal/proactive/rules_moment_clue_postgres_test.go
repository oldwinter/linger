package proactive

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

type proactivePGFixture struct {
	once       sync.Once
	err        error
	control    *pgxpool.Pool
	controlURL string
	template   string

	mu        sync.Mutex
	databases map[string]bool
}

var proactivePG proactivePGFixture

func TestMain(m *testing.M) {
	code := m.Run()
	if err := proactivePG.cleanup(); err != nil {
		fmt.Fprintf(os.Stderr, "FAIL: cleanup proactive PG fixture: %v\n", err)
		code = 1
	}
	os.Exit(code)
}

func (f *proactivePGFixture) prepare(ctx context.Context, controlURL string) error {
	cfg, err := pgxpool.ParseConfig(controlURL)
	if err != nil {
		return fmt.Errorf("parse TEST_DATABASE_URL: %w", err)
	}
	cfg.MaxConns = 4
	control, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return fmt.Errorf("connect control db: %w", err)
	}
	f.control = control
	f.controlURL = controlURL
	f.databases = make(map[string]bool)

	tplName, err := randomTestDBName("proactive_tpl_")
	if err != nil {
		return err
	}
	f.mu.Lock()
	f.databases[tplName] = true
	f.mu.Unlock()
	if _, err := control.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{tplName}.Sanitize()); err != nil {
		return fmt.Errorf("create template db %s: %w", tplName, err)
	}
	tplURL, err := testdb.WithDatabase(controlURL, tplName)
	if err != nil {
		return fmt.Errorf("template db URL: %w", err)
	}
	if err := migrations.Up(ctx, tplURL); err != nil {
		return fmt.Errorf("migrate template db %s: %w", tplName, err)
	}
	if _, err := control.Exec(ctx, "ALTER DATABASE "+pgx.Identifier{tplName}.Sanitize()+" WITH ALLOW_CONNECTIONS false"); err != nil {
		return fmt.Errorf("seal template db %s: %w", tplName, err)
	}
	f.template = tplName
	return nil
}

func (f *proactivePGFixture) pool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := t.Context()
	f.once.Do(func() {
		f.err = f.prepare(ctx, controlURL)
	})
	if f.err != nil {
		t.Fatalf("prepare proactive PG fixture: %v", f.err)
	}
	dbName, err := randomTestDBName("proactive_it_")
	if err != nil {
		t.Fatalf("random db name: %v", err)
	}
	f.mu.Lock()
	f.databases[dbName] = true
	f.mu.Unlock()
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if _, dropErr := f.control.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)"); dropErr == nil {
			f.mu.Lock()
			delete(f.databases, dbName)
			f.mu.Unlock()
		}
	})
	if _, err := f.control.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()+" TEMPLATE "+pgx.Identifier{f.template}.Sanitize()); err != nil {
		t.Fatalf("clone db %s: %v", dbName, err)
	}
	dbURL, err := testdb.WithDatabase(f.controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect cloned db %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func (f *proactivePGFixture) cleanup() error {
	if f.control == nil {
		return nil
	}
	defer f.control.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	f.mu.Lock()
	names := make([]string, 0, len(f.databases))
	for name := range f.databases {
		names = append(names, name)
	}
	f.mu.Unlock()
	var firstErr error
	for _, name := range names {
		if _, err := f.control.Exec(ctx, "DROP DATABASE IF EXISTS "+pgx.Identifier{name}.Sanitize()+" WITH (FORCE)"); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func randomTestDBName(prefix string) (string, error) {
	var raw [6]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return prefix + hex.EncodeToString(raw[:]), nil
}

func TestRecordMomentClueRejectsMalformedInputsWithoutLeakingPGErrorPostgres(t *testing.T) {
	pool := proactivePG.pool(t)
	svc := New(pool, nil, nil)
	fixedNow := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	owner := Owner{TenantID: "ten_clue_bad", ActorID: "act_clue_bad"}
	validClue := Clue{
		Matter:  "Follow up on quarterly invoice",
		Kind:    "work_failed",
		Leaning: "remind_directly",
	}

	cases := []struct {
		name  string
		owner Owner
		clue  Clue
		note  string
	}{
		{
			name:  "nul_in_clue_kind",
			owner: owner,
			clue:  Clue{Matter: "Follow up on invoice", Kind: "work_failed\x00bad", Leaning: "remind_directly"},
			note:  "clue from Moments feedback",
		},
		{
			name:  "invalid_utf8_in_clue_kind",
			owner: owner,
			clue:  Clue{Matter: "Follow up on invoice", Kind: "work_" + string([]byte{0xff, 0xfe}), Leaning: "remind_directly"},
			note:  "clue from Moments feedback",
		},
		{
			name:  "nul_in_clue_time",
			owner: owner,
			clue:  Clue{Matter: "Follow up on invoice", Kind: "work_failed", Time: strPtr("morning\x00"), Leaning: "remind_directly"},
			note:  "clue from Moments feedback",
		},
		{
			name:  "invalid_utf8_in_clue_time",
			owner: owner,
			clue:  Clue{Matter: "Follow up on invoice", Kind: "work_failed", Time: strPtr("morning" + string([]byte{0xff, 0xfe})), Leaning: "remind_directly"},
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
			name:  "overlong_multibyte_change_note_4001",
			owner: owner,
			clue:  validClue,
			note:  strings.Repeat("\u4e2d", 4001),
		},
		{
			name:  "nul_in_owner_tenant",
			owner: Owner{TenantID: "ten_\x00bad", ActorID: "act_clue_bad"},
			clue:  validClue,
			note:  "clean note",
		},
		{
			name:  "nul_in_owner_actor",
			owner: Owner{TenantID: "ten_clue_bad", ActorID: "act_\x00bad"},
			clue:  validClue,
			note:  "clean note",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.RecordMomentClue(t.Context(), tc.owner, tc.clue, tc.note)
			if !errors.Is(err, ErrInvalidRule) {
				var pgErr *pgconn.PgError
				if errors.As(err, &pgErr) {
					t.Fatalf("case %s leaked PostgreSQL SQLSTATE %s (%s): %v (isErrInvalidRule=%v)", tc.name, pgErr.Code, pgErr.ConstraintName, err, errors.Is(err, ErrInvalidRule))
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

func TestRecordMomentClueValidBoundariesAndNormalizationPostgres(t *testing.T) {
	pool := proactivePG.pool(t)
	svc := New(pool, nil, nil)
	fixedNow := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	owner := Owner{TenantID: "ten_clue_bound", ActorID: "act_clue_bound"}

	// 4000-rune ASCII note must pass Postgres length(change_note) <= 4000.
	ascii4000 := strings.Repeat("a", 4000)
	saved, err := svc.RecordMomentClue(t.Context(), owner, Clue{
		Matter:  "ASCII boundary note",
		Kind:    "   \t\n  ",
		Time:    strPtr("   "),
		Leaning: "stay_silent",
	}, ascii4000)
	if err != nil {
		t.Fatalf("4000-rune ASCII changeNote failed: %v", err)
	}
	if saved.Kind != "moments" || saved.Time != nil || saved.Seen != 1 || saved.LastSeen != "2026-12-28" {
		t.Fatalf("unexpected normalized clue: %+v", saved)
	}

	// Repeating with empty kind matches the normalized "moments" clue and increments Seen.
	savedAgain, err := svc.RecordMomentClue(t.Context(), owner, Clue{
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

	// 4000-rune 3-byte UTF-8 note (12,000 bytes, 4,000 PG characters) must pass.
	multibyte4000 := strings.Repeat("\u4e2d", 4000)
	savedMB, err := svc.RecordMomentClue(t.Context(), owner, Clue{
		Matter:  "Multibyte boundary note",
		Kind:    "  meeting_digest  ",
		Time:    strPtr("  weekday mornings  "),
		Leaning: "remind_directly",
	}, multibyte4000)
	if err != nil {
		t.Fatalf("4000-rune multibyte changeNote failed: %v", err)
	}
	if savedMB.Kind != "meeting_digest" || savedMB.Time == nil || *savedMB.Time != "weekday mornings" {
		t.Fatalf("unexpected multibyte clue: %+v", savedMB)
	}

	// 4000-rune 4-byte emoji note (16,000 bytes, 4,000 PG characters) + over-40-rune Time truncation.
	emoji4000 := strings.Repeat("\U0001f680", 4000)
	longTime := strings.Repeat("t", 60)
	savedEmoji, err := svc.RecordMomentClue(t.Context(), owner, Clue{
		Matter:  strings.Repeat("m", 140),
		Kind:    strings.Repeat("k", 80),
		Time:    &longTime,
		Leaning: "remind_directly",
	}, emoji4000)
	if err != nil {
		t.Fatalf("4000-rune emoji changeNote failed: %v", err)
	}
	if utf8.RuneCountInString(savedEmoji.Matter) != 120 || utf8.RuneCountInString(savedEmoji.Kind) != 60 ||
		savedEmoji.Time == nil || utf8.RuneCountInString(*savedEmoji.Time) != 40 {
		t.Fatalf("unexpected truncated fields: matter=%d kind=%d time=%v",
			utf8.RuneCountInString(savedEmoji.Matter), utf8.RuneCountInString(savedEmoji.Kind), savedEmoji.Time)
	}

	var storedNote string
	if err := pool.QueryRow(t.Context(), `
		SELECT change_note FROM public.proactive_guidelines
		WHERE tenant_id = $1 AND owner_actor_id = $2
		ORDER BY version DESC LIMIT 1`,
		owner.TenantID, owner.ActorID,
	).Scan(&storedNote); err != nil {
		t.Fatalf("read latest change_note: %v", err)
	}
	if storedNote != emoji4000 {
		t.Fatalf("stored 4000-rune emoji note length=%d runes, want 4000", utf8.RuneCountInString(storedNote))
	}
}

func TestRecordMomentClueConcurrentSameOwnerSerializedPostgres(t *testing.T) {
	pool := proactivePG.pool(t)
	svc := New(pool, nil, nil)
	fixedNow := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	t.Run("8_concurrent_same_clue_no_23505_or_lost_counts", func(t *testing.T) {
		owner := Owner{TenantID: "ten_conc_same", ActorID: "act_conc_same"}
		const workers = 8
		start := make(chan struct{})
		errs := make([]error, workers)
		var wg sync.WaitGroup
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, errs[idx] = svc.RecordMomentClue(t.Context(), owner, Clue{
					Matter:  "Shared release blocker",
					Kind:    "work_failed",
					Leaning: "remind_directly",
				}, fmt.Sprintf("concurrent click %d", idx))
			}(i)
		}
		close(start)
		wg.Wait()

		var failed int
		for i, err := range errs {
			if err != nil {
				failed++
				t.Errorf("worker %d failed: %v", i, err)
			}
		}
		if failed > 0 {
			t.Fatalf("%d/%d concurrent RecordMomentClue calls failed", failed, workers)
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
	})

	t.Run("16_concurrent_distinct_clues_all_preserved", func(t *testing.T) {
		owner := Owner{TenantID: "ten_conc_dist", ActorID: "act_conc_dist"}
		const workers = 16
		start := make(chan struct{})
		errs := make([]error, workers)
		var wg sync.WaitGroup
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				_, errs[idx] = svc.RecordMomentClue(t.Context(), owner, Clue{
					Matter:  fmt.Sprintf("Distinct matter %02d", idx),
					Kind:    "work_completed",
					Leaning: "track_for_follow_up",
				}, fmt.Sprintf("distinct click %d", idx))
			}(i)
		}
		close(start)
		wg.Wait()

		var failed int
		for i, err := range errs {
			if err != nil {
				failed++
				t.Errorf("worker %d failed: %v", i, err)
			}
		}
		if failed > 0 {
			t.Fatalf("%d/%d concurrent RecordMomentClue calls failed", failed, workers)
		}

		book, err := svc.Rules(t.Context(), owner)
		if err != nil {
			t.Fatalf("Rules: %v", err)
		}
		if book.Version != 1+workers {
			t.Fatalf("book.Version=%d, want %d", book.Version, 1+workers)
		}
		if len(book.Clues) != workers {
			t.Fatalf("len(book.Clues)=%d, want %d (lost concurrent clues)", len(book.Clues), workers)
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
	})
}

func TestRecordMomentClueConcurrentWithUpsertHumanRulePostgres(t *testing.T) {
	pool := proactivePG.pool(t)
	svc := New(pool, nil, nil)
	fixedNow := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	svc.SetClock(func() time.Time { return fixedNow })

	owner := Owner{TenantID: "ten_conc_mix", ActorID: "act_conc_mix"}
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
			_, clueErrs[idx] = svc.RecordMomentClue(t.Context(), owner, Clue{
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
}
