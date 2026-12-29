package meetingworkspace

import (
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type confirmTestFixture struct {
	pool         *pgxpool.Pool
	tenantID     string
	ownerActorID string
	roomID       string
	captureID    string
}

func seedConfirmFixture(t *testing.T, suffix string) confirmTestFixture {
	t.Helper()
	pool := meetingWorkspacePostgresSuite.Pool(t)
	ctx := t.Context()

	f := confirmTestFixture{
		pool:         pool,
		tenantID:     "tenant_cfg_" + suffix,
		ownerActorID: "actor_cfg_" + suffix,
		roomID:       "room_cfg_" + suffix,
		captureID:    "cap_cfg_" + suffix,
	}
	accountID := "acct_cfg_" + suffix
	voiceSessionID := "vs_cfg_" + suffix

	if _, err := pool.Exec(ctx, `
		INSERT INTO accounts (id, email, password_hash)
		VALUES ($1, $2, 'hash')
	`, accountID, "alice-"+suffix+"@example.test"); err != nil {
		t.Fatalf("insert account: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, account_id, kind, display_name)
		VALUES ($1, $2, $3, 'human', 'Alice')
	`, f.ownerActorID, f.tenantID, accountID); err != nil {
		t.Fatalf("insert actor: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO rooms (id, tenant_id, name, created_by_actor_id)
		VALUES ($1, $2, 'Confirm Room', $3)
	`, f.roomID, f.tenantID, f.ownerActorID); err != nil {
		t.Fatalf("insert room: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_members (room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, $3, 'owner', $3)
	`, f.roomID, f.tenantID, f.ownerActorID); err != nil {
		t.Fatalf("insert room member: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_sessions (id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, now())
	`, voiceSessionID, f.tenantID, f.roomID, f.ownerActorID, "room-"+suffix, "p-"+suffix); err != nil {
		t.Fatalf("insert voice session: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO capture_sessions (
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms,
			quick_notes_state, quick_notes, quick_notes_memo_fused
		) VALUES (
			$1, $2, $3, $4, 'finalized', $5, 0, 0, 60000, 'ready', '{"title":"Ready Notes","sections":[]}', false
		)
	`, f.captureID, f.tenantID, f.roomID, f.ownerActorID, voiceSessionID); err != nil {
		t.Fatalf("insert capture session: %v", err)
	}
	return f
}

func readSummaryConfigRow(t *testing.T, f confirmTestFixture) (store.MeetingSummaryConfig, bool) {
	t.Helper()
	row, err := store.New(f.pool).GetMeetingSummaryConfig(t.Context(), store.GetMeetingSummaryConfigParams{
		TenantID:         f.tenantID,
		OwnerActorID:     f.ownerActorID,
		CaptureSessionID: f.captureID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.MeetingSummaryConfig{}, false
	}
	if err != nil {
		t.Fatalf("GetMeetingSummaryConfig: %v", err)
	}
	return row, true
}

func TestConfirmWebSummaryConfigOutOfOrderMultiReplicaConvergesToHighestAcceptedAt(t *testing.T) {
	t.Parallel()
	f := seedConfirmFixture(t, "web_ooo")
	ctx := t.Context()

	replicaA := New(Config{Pool: f.pool})
	replicaB := New(Config{Pool: f.pool})

	t1 := time.Date(2026, 12, 29, 10, 0, 0, 100_000, time.UTC)
	t2 := time.Date(2026, 12, 29, 10, 0, 0, 101_000, time.UTC) // +1us newer
	t3 := time.Date(2026, 12, 29, 10, 0, 0, 102_000, time.UTC) // +2us reset to {}

	prepA, err := replicaA.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "decisions_actions", "detailed", "cal_a")
	if err != nil {
		t.Fatalf("prepare A: %v", err)
	}
	prepB, err := replicaB.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "one_on_one", "concise", "cal_b")
	if err != nil {
		t.Fatalf("prepare B: %v", err)
	}
	// Prepare alone must write ZERO rows.
	if _, existed := readSummaryConfigRow(t, f); existed {
		t.Fatal("PrepareWebSummaryRegenerateOptions must not write meeting_summary_configs")
	}

	// Replica B (newer accepted_at = T2) commits FIRST; Replica A (older T1,
	// with memo taint = true) arrives SECOND out of order!
	prepA.MemoFused = true
	if _, err := replicaB.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prepB, &t2); err != nil {
		t.Fatalf("confirm B: %v", err)
	}
	if _, err := replicaA.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prepA, &t1); err != nil {
		t.Fatalf("confirm A: %v", err)
	}

	got, existed := readSummaryConfigRow(t, f)
	if !existed {
		t.Fatal("expected meeting_summary_configs row")
	}
	if got.TemplateID.String != "one_on_one" || !got.TemplateID.Valid ||
		got.LengthMode.String != "concise" || !got.LengthMode.Valid ||
		got.CalendarSeriesID.String != "cal_b" || !got.CalendarSeriesID.Valid ||
		!got.UpdatedAt.Time.UTC().Equal(t2) ||
		!got.ManualRequestedAt.Time.UTC().Equal(t2) ||
		!got.LastSummaryMemoFused {
		t.Fatalf("out-of-order confirm clobbered newer winner B: got=%+v want one_on_one/concise/cal_b at %v fused=true", got, t2)
	}

	// Newer empty {} reset (T3 > T2) clears explicit overrides to NULL while
	// preserving last_summary_memo_fused=true.
	prepReset, err := replicaA.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "", "", "")
	if err != nil {
		t.Fatalf("prepare reset: %v", err)
	}
	if _, err := replicaA.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prepReset, &t3); err != nil {
		t.Fatalf("confirm reset: %v", err)
	}
	got, _ = readSummaryConfigRow(t, f)
	if got.TemplateID.Valid || got.LengthMode.Valid || got.CalendarSeriesID.Valid ||
		!got.UpdatedAt.Time.UTC().Equal(t3) || !got.ManualRequestedAt.Time.UTC().Equal(t3) ||
		!got.LastSummaryMemoFused {
		t.Fatalf("newer {} reset failed: got=%+v want NULL overrides at %v fused=true", got, t3)
	}

	// Legacy nil accepted_at fallback advances monotonically past T3.
	if _, err := replicaB.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prepB, nil); err != nil {
		t.Fatalf("confirm legacy nil acceptedAt: %v", err)
	}
	got, _ = readSummaryConfigRow(t, f)
	if got.TemplateID.String != "one_on_one" || !got.UpdatedAt.Time.UTC().After(t3) {
		t.Fatalf("legacy nil acceptedAt did not advance cleanly: got=%+v", got)
	}
}

func TestConfirmAgentAndMemoEpochBaselineAllowConcurrentWebConfirmToWin(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	t.Run("fresh_agent_insert_uses_epoch_and_preserves_later_owner_options", func(t *testing.T) {
		t.Parallel()
		f := seedConfirmFixture(t, "agent_epoch")
		svc := New(Config{Pool: f.pool})

		tWeb := time.Date(2026, 12, 29, 10, 0, 0, 500_000, time.UTC)
		tAgent1 := time.Date(2026, 12, 29, 10, 0, 1, 0, time.UTC) // later wall time than tWeb
		tAgent2 := time.Date(2026, 12, 29, 10, 0, 2, 0, time.UTC)

		// Agent creates the initial row first (updated_at = epoch).
		if _, err := svc.ConfirmAgentSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, false, &tAgent1); err != nil {
			t.Fatalf("agent confirm 1: %v", err)
		}
		got, existed := readSummaryConfigRow(t, f)
		if !existed || got.TemplateID.Valid || got.LengthMode.Valid || got.CalendarSeriesID.Valid ||
			!got.UpdatedAt.Time.UTC().Equal(time.Unix(0, 0).UTC()) ||
			!got.ManualRequestedAt.Time.UTC().Equal(tAgent1) {
			t.Fatalf("fresh agent row mismatch: %+v", got)
		}

		// Concurrent Web confirm with accepted_at = tWeb < tAgent1 still wins options
		// because tWeb > epoch, while manual_requested_at stays GREATEST(tAgent1, tWeb) = tAgent1!
		prepWeb, err := svc.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "product_review", "detailed", "cal_keep")
		if err != nil {
			t.Fatalf("prepare web: %v", err)
		}
		if _, err := svc.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prepWeb, &tWeb); err != nil {
			t.Fatalf("confirm web: %v", err)
		}
		got, _ = readSummaryConfigRow(t, f)
		if got.TemplateID.String != "product_review" || got.LengthMode.String != "detailed" ||
			got.CalendarSeriesID.String != "cal_keep" || !got.UpdatedAt.Time.UTC().Equal(tWeb) ||
			!got.ManualRequestedAt.Time.UTC().Equal(tAgent1) {
			t.Fatalf("web confirm after fresh agent insert mismatch: %+v", got)
		}

		// Subsequent Agent confirm (T_agent2 > T_web) MUST preserve all Web options
		// and updated_at while advancing manual_requested_at and OR-ing memo taint.
		if _, err := svc.ConfirmAgentSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, true, &tAgent2); err != nil {
			t.Fatalf("agent confirm 2: %v", err)
		}
		got, _ = readSummaryConfigRow(t, f)
		if got.TemplateID.String != "product_review" || got.LengthMode.String != "detailed" ||
			got.CalendarSeriesID.String != "cal_keep" || !got.UpdatedAt.Time.UTC().Equal(tWeb) ||
			!got.ManualRequestedAt.Time.UTC().Equal(tAgent2) || !got.LastSummaryMemoFused {
			t.Fatalf("agent confirm mutated owner options or updated_at: %+v", got)
		}
	})

	t.Run("put_memo_insert_uses_epoch_and_never_bumps_updated_at", func(t *testing.T) {
		t.Parallel()
		f := seedConfirmFixture(t, "memo_epoch")
		svc := New(Config{Pool: f.pool})

		if _, err := svc.PutMemo(ctx, f.tenantID, f.ownerActorID, f.captureID, "Private note", 0, nil); err != nil {
			t.Fatalf("PutMemo initial: %v", err)
		}
		got, existed := readSummaryConfigRow(t, f)
		if !existed || !got.LastSummaryMemoFused || !got.UpdatedAt.Time.UTC().Equal(time.Unix(0, 0).UTC()) {
			t.Fatalf("PutMemo fresh config row should have epoch updated_at: %+v", got)
		}

		tWeb := time.Date(2026, 12, 29, 10, 0, 0, 123_456_000, time.UTC)
		prep, err := svc.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, "one_on_one", "concise", "")
		if err != nil {
			t.Fatalf("prepare web: %v", err)
		}
		if _, err := svc.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prep, &tWeb); err != nil {
			t.Fatalf("confirm web: %v", err)
		}
		// Another PutMemo edit MUST NOT change updated_at on meeting_summary_configs.
		if _, err := svc.PutMemo(ctx, f.tenantID, f.ownerActorID, f.captureID, "Updated private note", 1, nil); err != nil {
			t.Fatalf("PutMemo update: %v", err)
		}
		got, _ = readSummaryConfigRow(t, f)
		if got.TemplateID.String != "one_on_one" || !got.UpdatedAt.Time.UTC().Equal(tWeb) || !got.LastSummaryMemoFused {
			t.Fatalf("PutMemo update mutated updated_at or template_id: %+v", got)
		}
	})
}

func TestConfirmWebSummaryConfigAtomicWithConcurrentDeleteTemplate(t *testing.T) {
	t.Parallel()
	f := seedConfirmFixture(t, "del_tpl")
	ctx := t.Context()

	svcA := New(Config{Pool: f.pool})
	svcB := New(Config{Pool: f.pool})

	// 1. DeleteTemplate before ConfirmWebSummaryConfig: EXISTS guard stores NULL template_id.
	tpl, err := svcA.CreateTemplate(ctx, f.tenantID, f.ownerActorID, CreateTemplateInput{
		Slug:               "mid_rpc_deleted",
		NameEn:             "Mid RPC Deleted",
		Sections:           []TemplateSection{{Key: "s1", HeadingEn: "Summary"}},
		PromptInstructions: "Summarize {{meeting_title}}.",
		AllowedVariables:   []string{"meeting_title"},
		DefaultLengthMode:  string(LengthModeDetailed),
	})
	if err != nil {
		t.Fatalf("CreateTemplate: %v", err)
	}
	prepared, err := svcA.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, tpl.ID, "detailed", "")
	if err != nil {
		t.Fatalf("PrepareWebSummaryRegenerateOptions: %v", err)
	}
	if prepared.Template.IsBuiltin || prepared.Template.Name.En != "Mid RPC Deleted" {
		t.Fatalf("expected custom template metadata on prepared result, got %+v", prepared.Template)
	}
	if err := svcB.DeleteTemplate(ctx, f.tenantID, f.ownerActorID, tpl.ID); err != nil {
		t.Fatalf("DeleteTemplate: %v", err)
	}
	tConfirm := time.Date(2026, 12, 29, 10, 10, 0, 0, time.UTC)
	if _, err := svcA.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prepared, &tConfirm); err != nil {
		t.Fatalf("ConfirmWebSummaryConfig after delete: %v", err)
	}
	got, existed := readSummaryConfigRow(t, f)
	if !existed || got.TemplateID.Valid || got.LengthMode.String != "detailed" || !got.UpdatedAt.Time.UTC().Equal(tConfirm) {
		t.Fatalf("deleted custom template must never be revived: got=%+v", got)
	}

	// 2. DeleteTemplate clears an existing committed row's template_id WITHOUT mutating updated_at.
	tpl2, err := svcA.CreateTemplate(ctx, f.tenantID, f.ownerActorID, CreateTemplateInput{
		Slug:              "clear_keep_ts",
		NameEn:            "Clear Keep TS",
		Sections:          []TemplateSection{{Key: "s1", HeadingEn: "Summary"}},
		DefaultLengthMode: string(LengthModeStandard),
	})
	if err != nil {
		t.Fatalf("CreateTemplate 2: %v", err)
	}
	prep2, err := svcA.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, tpl2.ID, "concise", "")
	if err != nil {
		t.Fatalf("prepare 2: %v", err)
	}
	tKeep := tConfirm.Add(time.Second)
	if _, err := svcA.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, prep2, &tKeep); err != nil {
		t.Fatalf("confirm 2: %v", err)
	}
	if err := svcB.DeleteTemplate(ctx, f.tenantID, f.ownerActorID, tpl2.ID); err != nil {
		t.Fatalf("DeleteTemplate 2: %v", err)
	}
	got, _ = readSummaryConfigRow(t, f)
	if got.TemplateID.Valid || !got.UpdatedAt.Time.UTC().Equal(tKeep) {
		t.Fatalf("DeleteTemplate must clear template_id without mutating updated_at: got=%+v want updated_at=%v", got, tKeep)
	}

	// 3. 20-iteration concurrent race between ConfirmWebSummaryConfig and DeleteTemplate:
	// ZERO deadlocks and ZERO surviving references to deleted custom templates.
	for i := range 20 {
		raceTpl, err := svcA.CreateTemplate(ctx, f.tenantID, f.ownerActorID, CreateTemplateInput{
			Slug:              fmt.Sprintf("race_tpl_%d", i),
			NameEn:            fmt.Sprintf("Race %d", i),
			Sections:          []TemplateSection{{Key: "s1", HeadingEn: "Summary"}},
			DefaultLengthMode: string(LengthModeStandard),
		})
		if err != nil {
			t.Fatalf("iter %d CreateTemplate: %v", i, err)
		}
		racePrep, err := svcA.PrepareWebSummaryRegenerateOptions(ctx, f.tenantID, f.ownerActorID, f.captureID, raceTpl.ID, "detailed", "")
		if err != nil {
			t.Fatalf("iter %d prepare: %v", i, err)
		}
		ts := tKeep.Add(time.Duration(i+1) * time.Millisecond)

		start := make(chan struct{})
		var wg sync.WaitGroup
		var confirmErr, deleteErr error
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, confirmErr = svcA.ConfirmWebSummaryConfig(ctx, f.tenantID, f.ownerActorID, f.captureID, racePrep, &ts)
		}()
		go func() {
			defer wg.Done()
			<-start
			deleteErr = svcB.DeleteTemplate(ctx, f.tenantID, f.ownerActorID, raceTpl.ID)
		}()
		close(start)
		wg.Wait()
		if confirmErr != nil {
			t.Fatalf("iter %d confirm error (possible deadlock): %v", i, confirmErr)
		}
		if deleteErr != nil {
			t.Fatalf("iter %d delete error (possible deadlock): %v", i, deleteErr)
		}
		row, _ := readSummaryConfigRow(t, f)
		if row.TemplateID.Valid && row.TemplateID.String == raceTpl.ID {
			t.Fatalf("iter %d dangling deleted custom template %s survived in meeting_summary_configs", i, raceTpl.ID)
		}
	}
}
