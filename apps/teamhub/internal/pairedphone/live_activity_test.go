package pairedphone_test

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestLiveActivityGrantAndDesktopHandoffPostgres(t *testing.T) {
	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	svc := pairedphone.New(pool)
	queries := store.New(pool)

	accountID := "acc_la_test"
	phoneID := "phone_la_test"
	sessionID := "sess_la_test"
	pubKey := make([]byte, 32)
	_, _ = rand.Read(pubKey)
	tokHash := make([]byte, 32)
	_, _ = rand.Read(tokHash)

	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM river_job WHERE kind = 'mobile.push.live_activity' AND args->>'account_id' = $1`, accountID)
		_, _ = pool.Exec(context.Background(), `DELETE FROM accounts WHERE id = $1`, accountID)
	})

	if _, err := pool.Exec(ctx, `INSERT INTO accounts (id, password_hash, email) VALUES ($1, 'hash', 'la-test@example.com')`, accountID); err != nil {
		t.Fatalf("seed account: %v", err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO auth_sessions (id, account_id, token_hash, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, sessionID, accountID, tokHash); err != nil {
		t.Fatalf("seed session: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO paired_phones (id, account_id, public_key, name, platform, confirmation_code, approved_at, session_id, push_grant, push_service_url)
		VALUES ($1, $2, $3, 'iPhone', 'ios', '123456', now(), $4, 'primary_alert_grant', 'https://push.example.test')
	`, phoneID, accountID, pubKey, sessionID); err != nil {
		t.Fatalf("seed paired phone: %v", err)
	}

	// 1. Locked while active with NO Live Activity grant yet -> noop / no_registered_phone (iOS alert grant is never used).
	res, err := svc.RecordAndDispatchDesktopHandoff(ctx, pairedphone.DesktopHandoffDispatchInput{
		AccountID:             accountID,
		ComputerID:            "comp_1",
		LockState:             "locked",
		DefaultPushServiceURL: "https://push.example.test",
		ContentState: mobilepush.LiveActivityContentState{
			ActiveCount:       1,
			PrimaryAgentLabel: "Build Bot",
			State:             "working",
			RiskTier:          "none",
		},
	})
	if err != nil {
		t.Fatalf("dispatch without LA grant: %v", err)
	}
	if res.HandoffTriggered || res.Action != "noop" || res.Reason != "no_registered_phone" {
		t.Fatalf("unexpected no-grant result: %+v", res)
	}

	// 2. Register push_to_start and activity_update grants.
	actID := "act_99"
	enabled := true
	if err := svc.SetLiveActivityGrant(ctx, phoneID, pairedphone.LiveActivityGrantInput{
		TokenKind:      pairedphone.LiveActivityTokenKindPushToStart,
		Grant:          "sealed_pts_1",
		HandoffEnabled: &enabled,
	}); err != nil {
		t.Fatalf("SetLiveActivityGrant push_to_start: %v", err)
	}
	if err := svc.SetLiveActivityGrant(ctx, phoneID, pairedphone.LiveActivityGrantInput{
		TokenKind:  pairedphone.LiveActivityTokenKindActivityUpdate,
		Grant:      "sealed_upd_1",
		ActivityID: &actID,
	}); err != nil {
		t.Fatalf("SetLiveActivityGrant activity_update: %v", err)
	}

	// 3. Locked while idle -> noop / idle, zero River jobs enqueued.
	idleRes, err := svc.RecordAndDispatchDesktopHandoff(ctx, pairedphone.DesktopHandoffDispatchInput{
		AccountID:             accountID,
		ComputerID:            "comp_1",
		LockState:             "locked",
		DefaultPushServiceURL: "https://push.example.test",
	})
	if err != nil {
		t.Fatalf("dispatch idle lock: %v", err)
	}
	if idleRes.HandoffTriggered || idleRes.Action != "noop" || idleRes.Reason != "idle" {
		t.Fatalf("unexpected idle lock result: %+v", idleRes)
	}
	var jobCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind = 'mobile.push.live_activity' AND args->>'account_id' = $1`, accountID).Scan(&jobCount); err != nil {
		t.Fatalf("count jobs after idle: %v", err)
	}
	if jobCount != 0 {
		t.Fatalf("expected 0 jobs on idle lock, got %d", jobCount)
	}

	// 4. Locked while active -> enqueues start job and persists handoff_active=true.
	startRes, err := svc.RecordAndDispatchDesktopHandoff(ctx, pairedphone.DesktopHandoffDispatchInput{
		AccountID:             accountID,
		ComputerID:            "comp_1",
		LockState:             "locked",
		DefaultPushServiceURL: "https://push.example.test",
		HostName:              "Work Mac",
		EventID:               "evt_start_1",
		ContentState: mobilepush.LiveActivityContentState{
			ActiveCount:       2,
			NeedsYouCount:     1,
			PrimaryAgentLabel: "Release Bot",
			State:             "needs_you",
			RiskTier:          "high",
		},
		ContentStateJSON: []byte(`{"state":"needs_you"}`),
	})
	if err != nil {
		t.Fatalf("dispatch active lock: %v", err)
	}
	if !startRes.HandoffTriggered || startRes.Action != "start" {
		t.Fatalf("unexpected start result: %+v", startRes)
	}
	stateRow, err := queries.GetDesktopHandoffState(ctx, store.GetDesktopHandoffStateParams{AccountID: accountID, ComputerID: "comp_1"})
	if err != nil || stateRow.LockState != "locked" || !stateRow.HandoffActive {
		t.Fatalf("unexpected desktop_handoff_states row: %+v err=%v", stateRow, err)
	}

	var rawArgs []byte
	if err := pool.QueryRow(ctx, `SELECT args FROM river_job WHERE kind = 'mobile.push.live_activity' AND args->>'account_id' = $1 ORDER BY id DESC LIMIT 1`, accountID).Scan(&rawArgs); err != nil {
		t.Fatalf("read enqueued start job: %v", err)
	}
	var enqueuedArgs mobilepush.LiveActivityArgs
	if err := json.Unmarshal(rawArgs, &enqueuedArgs); err != nil {
		t.Fatalf("unmarshal start args: %v", err)
	}
	if enqueuedArgs.Event != mobilepush.LiveActivityEventStart || enqueuedArgs.ContentState.NeedsYouCount != 1 {
		t.Fatalf("unexpected enqueued start args: %+v", enqueuedArgs)
	}

	// 5. Deliver the enqueued start job through mobilepush.Worker against a mock Relay returning 410 Gone:
	//    must clear ONLY push_to_start_grant and preserve primary push_grant and active_activity_grant.
	relaySrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusGone)
	}))
	defer relaySrv.Close()

	if _, err := pool.Exec(ctx, `UPDATE paired_phones SET push_service_url = $2 WHERE id = $1`, phoneID, relaySrv.URL); err != nil {
		t.Fatalf("point phone to test relay: %v", err)
	}
	worker := mobilepush.NewWorker(pool, "0123456789abcdef0123456789abcdef", relaySrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	worker.SetDefaultPushServiceURL(relaySrv.URL)
	if err := worker.DeliverLiveActivity(ctx, enqueuedArgs); err != nil {
		t.Fatalf("DeliverLiveActivity 410: %v", err)
	}

	var primaryGrant, ptsGrant, updGrant string
	if err := pool.QueryRow(ctx, `SELECT coalesce(push_grant,''), push_to_start_grant, active_activity_grant FROM paired_phones WHERE id = $1`, phoneID).Scan(&primaryGrant, &ptsGrant, &updGrant); err != nil {
		t.Fatalf("inspect grants after 410: %v", err)
	}
	if primaryGrant != "primary_alert_grant" || ptsGrant != "" || updGrant != "sealed_upd_1" {
		t.Fatalf("expected only push_to_start_grant evicted; got primary=%q pts=%q upd=%q", primaryGrant, ptsGrant, updGrant)
	}

	// 6. Unlocked -> still dispatches end via remaining active_activity_grant and sets handoff_active=false.
	endRes, err := svc.RecordAndDispatchDesktopHandoff(ctx, pairedphone.DesktopHandoffDispatchInput{
		AccountID:             accountID,
		ComputerID:            "comp_1",
		LockState:             "unlocked",
		DefaultPushServiceURL: relaySrv.URL,
		EventID:               "evt_end_1",
	})
	if err != nil {
		t.Fatalf("dispatch unlock: %v", err)
	}
	if !endRes.HandoffTriggered || endRes.Action != "end" {
		t.Fatalf("unexpected unlock result: %+v", endRes)
	}

	// 6b. Unlocking again while handoff_active is already false must be a noop
	// and enqueue zero additional end jobs.
	var jobsBeforeRedundantUnlock int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind = 'mobile.push.live_activity' AND args->>'account_id' = $1`, accountID).Scan(&jobsBeforeRedundantUnlock); err != nil {
		t.Fatalf("count jobs before redundant unlock: %v", err)
	}
	noopUnlock, err := svc.RecordAndDispatchDesktopHandoff(ctx, pairedphone.DesktopHandoffDispatchInput{
		AccountID:             accountID,
		ComputerID:            "comp_1",
		LockState:             "unlocked",
		DefaultPushServiceURL: relaySrv.URL,
		EventID:               "evt_end_2",
	})
	if err != nil {
		t.Fatalf("redundant unlock: %v", err)
	}
	if noopUnlock.HandoffTriggered || noopUnlock.Action != "noop" || noopUnlock.Reason != "not_active" {
		t.Fatalf("expected noop/not_active on redundant unlock, got %+v", noopUnlock)
	}
	var jobsAfterRedundantUnlock int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM river_job WHERE kind = 'mobile.push.live_activity' AND args->>'account_id' = $1`, accountID).Scan(&jobsAfterRedundantUnlock); err != nil {
		t.Fatalf("count jobs after redundant unlock: %v", err)
	}
	if jobsAfterRedundantUnlock != jobsBeforeRedundantUnlock {
		t.Fatalf("redundant unlock enqueued jobs: before=%d after=%d", jobsBeforeRedundantUnlock, jobsAfterRedundantUnlock)
	}

	// 6c. Quick lock->unlock when iOS only has push_to_start_grant (no active_activity_grant yet)
	// must NOT enqueue end or evict push_to_start_grant.
	if err := svc.ClearLiveActivityGrant(ctx, phoneID, pairedphone.LiveActivityTokenKindActivityUpdate); err != nil {
		t.Fatalf("clear active_activity_grant: %v", err)
	}
	if err := svc.SetLiveActivityGrant(ctx, phoneID, pairedphone.LiveActivityGrantInput{
		TokenKind: pairedphone.LiveActivityTokenKindPushToStart,
		Grant:     "sealed_pts_keep",
	}); err != nil {
		t.Fatalf("re-register push_to_start_grant: %v", err)
	}
	quickLock, err := svc.RecordAndDispatchDesktopHandoff(ctx, pairedphone.DesktopHandoffDispatchInput{
		AccountID:             accountID,
		ComputerID:            "comp_1",
		LockState:             "locked",
		DefaultPushServiceURL: relaySrv.URL,
		ContentState: mobilepush.LiveActivityContentState{
			ActiveCount: 1,
			State:       "working",
		},
	})
	if err != nil || !quickLock.HandoffTriggered || quickLock.Action != "start" {
		t.Fatalf("quick lock result=%+v err=%v", quickLock, err)
	}
	quickUnlock, err := svc.RecordAndDispatchDesktopHandoff(ctx, pairedphone.DesktopHandoffDispatchInput{
		AccountID:             accountID,
		ComputerID:            "comp_1",
		LockState:             "unlocked",
		DefaultPushServiceURL: relaySrv.URL,
	})
	if err != nil {
		t.Fatalf("quick unlock: %v", err)
	}
	if quickUnlock.HandoffTriggered || quickUnlock.Action != "noop" || quickUnlock.Reason != "no_registered_phone" {
		t.Fatalf("quick unlock without active_activity_grant must be noop/no_registered_phone, got %+v", quickUnlock)
	}
	if err := pool.QueryRow(ctx, `SELECT push_to_start_grant FROM paired_phones WHERE id = $1`, phoneID).Scan(&ptsGrant); err != nil {
		t.Fatalf("check pts grant preserved: %v", err)
	}
	if ptsGrant != "sealed_pts_keep" {
		t.Fatalf("push_to_start_grant must remain preserved after quick unlock, got %q", ptsGrant)
	}

	// 7. Clear remaining Live Activity grant explicitly.
	if err := svc.ClearLiveActivityGrant(ctx, phoneID, ""); err != nil {
		t.Fatalf("ClearLiveActivityGrant all: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT coalesce(push_grant,''), push_to_start_grant, active_activity_grant, activity_id FROM paired_phones WHERE id = $1`, phoneID).Scan(&primaryGrant, &ptsGrant, &updGrant, &actID); err != nil {
		t.Fatalf("inspect grants after clear: %v", err)
	}
	if primaryGrant != "primary_alert_grant" || ptsGrant != "" || updGrant != "" || actID != "" {
		t.Fatalf("expected all LA grants cleared while preserving primary push_grant; got primary=%q pts=%q upd=%q act=%q", primaryGrant, ptsGrant, updGrant, actID)
	}
}
