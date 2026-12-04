package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TestProactiveHerdrEventsAreJudgedLikeAppEventsUnderTheirComputer checks that
// a herdr pane state reported by the Human's own Local Computer is admitted by
// that Computer instead of an app grant, then judged like a mail: once per
// pane state a day, deferred to tracking during quiet hours (with no daily
// reminder limit outside quiet hours), and dropped once the Computer is removed.
func TestProactiveHerdrEventsAreJudgedLikeAppEventsUnderTheirComputer(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	roomID := anotherMeRoomID(t, pool, "actor_acme_alice")
	var computerID, agentID string
	if err := pool.QueryRow(t.Context(), `SELECT computer_id FROM local_computers WHERE owner_tenant_id=$1 AND owner_actor_id='actor_acme_alice' AND removed_at IS NULL`, acmeTenant).Scan(&computerID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(t.Context(), `SELECT actor_id FROM agent_registrations WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&agentID); err != nil {
		t.Fatal(err)
	}
	judge := func(context.Context, proactive.EventJudgeRequest) (string, error) {
		return "[Proactive event: decide yourself]", nil
	}
	at := func(hour int) func() time.Time {
		return func() time.Time { return time.Date(2026, 11, 13, hour, 0, 0, 0, time.Local) }
	}
	day := proactive.New(pool, judge, nil).WithClock(at(10))
	night := proactive.New(pool, judge, nil).WithClock(at(1))
	blocked := func(seq int64) proactive.Event {
		return proactive.HerdrEvent(acmeTenant, "actor_acme_alice", proactive.HerdrReport{
			ComputerID: computerID, Kind: proactive.HerdrAgentBlocked, PaneID: "w1:p1", StateChangeSeq: seq, Agent: "codex", Tail: "A or B?",
		})
	}
	wakes := func(where string) int {
		return countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1 AND local_computer_id=$2 AND connection_grant='null'::jsonb AND `+where, roomID, computerID)
	}

	if outcome, err := day.HandleEvent(t.Context(), blocked(5)); err != nil || outcome.Skipped != "" ||
		wakes(`body LIKE '%herdr ask --pane w1:p1 --state 5 %' AND body NOT LIKE '%do not tell them now%'`) != 1 {
		t.Fatalf("first state=%+v err=%v", outcome, err)
	}
	if outcome, err := day.HandleEvent(t.Context(), blocked(5)); err != nil || outcome.Skipped != "already_judged" || wakes("true") != 1 {
		t.Fatalf("same pane state=%+v err=%v", outcome, err)
	}
	// 01:00: the next question is recorded for the morning (deferred until 08:00), not told.
	if outcome, err := night.HandleEvent(t.Context(), blocked(6)); err != nil || outcome.Skipped != "gated_to_tracking" ||
		wakes(`body LIKE '%do not tell them now%--state 6 %' AND deliver_at IS NOT NULL AND NOT urgent`) != 1 {
		t.Fatalf("quiet hours=%+v err=%v", outcome, err)
	}
	// A card is how AnotherMe tells the Human about a blocked pane, so TeamHub
	// refuses one for a gated question until its gate lifts; one that could
	// remind may be asked any time.
	owner := proactive.Owner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	askable := func(service *proactive.Service, seq int64) proactive.HerdrAsk {
		t.Helper()
		ask, err := service.HerdrAskable(t.Context(), owner, computerID, "w1:p1", seq)
		if err != nil {
			t.Fatal(err)
		}
		return ask
	}
	if got := askable(night, 6); got != proactive.HerdrAskGated {
		t.Fatalf("gated question in quiet hours=%v", got)
	}
	if got := askable(day, 6); got != proactive.HerdrAskAllowed {
		t.Fatalf("gated question after the quiet hours=%v", got)
	}
	if got := askable(night, 5); got != proactive.HerdrAskAllowed {
		t.Fatalf("question that could remind=%v", got)
	}
	if got := askable(day, 99); got != proactive.HerdrAskUnreported {
		t.Fatalf("unreported pane state=%v", got)
	}
	// Outside quiet hours there is no daily reminder limit: additional daytime
	// pane states (including past the former 5/day threshold) remain allowed.
	for seq := int64(7); seq <= 11; seq++ {
		if outcome, err := day.HandleEvent(t.Context(), blocked(seq)); err != nil || outcome.Skipped != "" {
			t.Fatalf("reminder %d=%+v err=%v", seq, outcome, err)
		}
	}
	// Daytime questions remain askable (including once quiet hours lift for state 6),
	// while a quiet-hours-only state stays gated while quiet hours still hold.
	if got, heldDay, heldNight, told := askable(day, 11), askable(day, 6), askable(night, 6), askable(night, 11); got != proactive.HerdrAskAllowed || heldDay != proactive.HerdrAskAllowed || heldNight != proactive.HerdrAskGated || told != proactive.HerdrAskAllowed {
		t.Fatalf("post-reminder askable: day11=%v day6=%v night6=%v night11=%v", got, heldDay, heldNight, told)
	}

	// A report is queued for the Computer's owner from TeamHub's record.
	if err := day.EnqueueHerdrEvent(t.Context(), proactive.HerdrReport{ComputerID: "computer_unknown", Kind: proactive.HerdrAgentBlocked, PaneID: "w1:p1"}); !errors.Is(err, proactive.ErrUnknownComputer) {
		t.Fatalf("unknown Computer: %v", err)
	}
	if err := day.EnqueueHerdrEvent(t.Context(), proactive.HerdrReport{ComputerID: computerID, Kind: proactive.HerdrAgentFinished, PaneID: "w1:p2", StateChangeSeq: 3}); err != nil {
		t.Fatal(err)
	}
	if countRows(t, env, `SELECT count(*) FROM river_job WHERE kind='proactive.event' AND args->'event'->>'computer_id'=$1
		AND args->'event'->>'owner_actor_id'='actor_acme_alice' AND args->'event'->>'grant' IS NULL`, computerID) != 1 {
		t.Fatal("the herdr report was not queued as the owner's event")
	}

	queries := store.New(pool)
	computer := pgtype.Text{String: computerID, Valid: true}
	if ok, err := reminder.WakeAuthorized(t.Context(), queries, reminder.SourceEvent, acmeTenant, "actor_acme_alice", agentID, []byte("null"), computer); err != nil || !ok {
		t.Fatalf("the owner's Computer does not admit its wake: %v %v", ok, err)
	}
	if ok, err := reminder.WakeAuthorized(t.Context(), queries, reminder.SourceEvent, acmeTenant, "actor_acme_bob", agentID, []byte("null"), computer); err != nil || ok {
		t.Fatalf("another Human's wake was admitted by this Computer: %v %v", ok, err)
	}
	if _, err := pool.Exec(t.Context(), `UPDATE local_computers SET status='removed', removed_at=now() WHERE computer_id=$1`, computerID); err != nil {
		t.Fatal(err)
	}
	if ok, err := reminder.WakeAuthorized(t.Context(), queries, reminder.SourceEvent, acmeTenant, "actor_acme_alice", agentID, []byte("null"), computer); err != nil || ok {
		t.Fatalf("a removed Computer still admits its wake: %v %v", ok, err)
	}
	if outcome, err := day.HandleEvent(t.Context(), blocked(12)); err != nil || outcome.Skipped != "authorization_revoked" {
		t.Fatalf("removed Computer=%+v err=%v", outcome, err)
	}
}

func TestHerdrCoreBlockedTerminalEnqueuesMobilePush(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	roomID := anotherMeRoomID(t, pool, "actor_acme_alice")

	var computerID, aliceAccountID string
	if err := pool.QueryRow(t.Context(),
		`SELECT computer_id FROM local_computers WHERE owner_tenant_id=$1 AND owner_actor_id='actor_acme_alice' AND removed_at IS NULL`,
		acmeTenant,
	).Scan(&computerID); err != nil {
		t.Fatalf("lookup computer: %v", err)
	}
	if err := pool.QueryRow(t.Context(),
		`SELECT account_id FROM actors WHERE id='actor_acme_alice' AND tenant_id=$1`,
		acmeTenant,
	).Scan(&aliceAccountID); err != nil {
		t.Fatalf("lookup alice account: %v", err)
	}

	countPushJobs := func() int {
		t.Helper()
		return countRows(t, env, `SELECT count(*) FROM river_job WHERE kind='mobile.push.terminal_blocked' AND queue='mobile' AND args->>'tenant_id'=$1`, acmeTenant)
	}

	makeBlocked := func(kind string, turn, statusMs int64, msg, tail string) proactive.HerdrCoreReport {
		return proactive.HerdrCoreReport{
			ComputerID: computerID,
			Kind:       kind,
			Address:    "vps/t7",
			Machine:    "vps",
			Turn:       turn,
			StatusMs:   statusMs,
			Status:     &proactive.HerdrCoreStatus{State: "blocked", Kind: "permission", App: "codex", Msg: msg},
			Name:       "deploy",
			Cwd:        "/srv/app",
			Title:      "deploy",
			Labels:     map[string]string{proactive.HerdrCoreLabelRoom: roomID},
			Tail:       tail,
		}
	}

	// 1. Mobile push disabled/unconfigured (nil enqueuer) is a clean no-op.
	disabledSvc := proactive.New(pool, nil, nil)
	if err := disabledSvc.EnqueueHerdrCoreEvent(t.Context(), makeBlocked(proactive.HerdrCoreAgentBlocked, 1, 1000, "Approve?", "Approve? [y/N]")); err != nil {
		t.Fatalf("disabled blocked transition: %v", err)
	}
	if got := countPushJobs(); got != 0 {
		t.Fatalf("push jobs with nil enqueuer = %d, want 0", got)
	}
	// Clear alert before testing enabled path.
	if err := disabledSvc.EnqueueHerdrCoreEvent(t.Context(), proactive.HerdrCoreReport{
		ComputerID: computerID,
		Kind:       proactive.HerdrCoreTerminalChanged,
		Address:    "vps/t7",
		Turn:       1,
		StatusMs:   1100,
		Status:     &proactive.HerdrCoreStatus{State: "running"},
	}); err != nil {
		t.Fatalf("clear alert: %v", err)
	}

	// 2. Enabled push enqueuer with no push-enabled paired phone is also a clean no-op.
	svc := proactive.New(pool, nil, nil)
	svc.SetBlockedTerminalPushEnqueuer(proactive.EnqueueBlockedTerminalPushTx)
	if err := svc.EnqueueHerdrCoreEvent(t.Context(), makeBlocked(proactive.HerdrCoreAgentBlocked, 2, 2000, "Approve?", "Approve? [y/N]")); err != nil {
		t.Fatalf("no-phone blocked transition: %v", err)
	}
	if got := countPushJobs(); got != 0 {
		t.Fatalf("push jobs without paired phone = %d, want 0", got)
	}
	if err := svc.EnqueueHerdrCoreEvent(t.Context(), proactive.HerdrCoreReport{
		ComputerID: computerID,
		Kind:       proactive.HerdrCoreTerminalChanged,
		Address:    "vps/t7",
		Turn:       2,
		StatusMs:   2100,
		Status:     &proactive.HerdrCoreStatus{State: "running"},
	}); err != nil {
		t.Fatalf("clear no-phone alert: %v", err)
	}

	// 3. Register an approved paired phone with an active push grant for Alice.
	type pushPayload struct {
		Grant  string `json:"grant"`
		Kind   string `json:"kind"`
		Handle struct {
			HostID  string `json:"host_id"`
			RoomID  string `json:"room_id"`
			EventID string `json:"event_id"`
		} `json:"handle"`
	}
	var pushMu sync.Mutex
	var delivered []pushPayload
	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req pushPayload
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		pushMu.Lock()
		delivered = append(delivered, req)
		pushMu.Unlock()
		w.WriteHeader(http.StatusAccepted)
	}))
	defer pushSrv.Close()

	if _, err := pool.Exec(t.Context(), `
		INSERT INTO auth_sessions (id, account_id, token_hash, expires_at)
		VALUES ('sess_phone_herdr_push', $1, decode(repeat('aa', 32), 'hex'), now() + interval '1 day')
	`, aliceAccountID); err != nil {
		t.Fatalf("seed paired phone session: %v", err)
	}
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO paired_phones (
			id, account_id, public_key, name, platform, confirmation_code,
			approved_at, session_id, push_grant, push_service_url, push_decisions
		)
		VALUES (
			'phone_herdr_push', $1, decode(repeat('11', 32), 'hex'), 'Test iPhone', 'ios', '123456',
			now(), 'sess_phone_herdr_push', 'grant-herdr-test', $2, true
		)
	`, aliceAccountID, pushSrv.URL); err != nil {
		t.Fatalf("seed paired phone: %v", err)
	}

	// Fresh transition into blocked enqueues exactly one push job.
	if err := svc.EnqueueHerdrCoreEvent(t.Context(), makeBlocked(proactive.HerdrCoreAgentBlocked, 4, 4000, "Apply migration?", "Apply migration? [y/N]")); err != nil {
		t.Fatalf("fresh blocked transition: %v", err)
	}
	if got := countPushJobs(); got != 1 {
		t.Fatalf("push jobs after fresh blocked = %d, want 1", got)
	}

	// Repeated blocked heartbeats (identical agent_blocked and terminal_changed
	// with blocked state and updated status_ms/tail) must not enqueue duplicates.
	if err := svc.EnqueueHerdrCoreEvent(t.Context(), makeBlocked(proactive.HerdrCoreAgentBlocked, 4, 4000, "Apply migration?", "Apply migration? [y/N]")); err != nil {
		t.Fatalf("duplicate blocked heartbeat: %v", err)
	}
	if err := svc.EnqueueHerdrCoreEvent(t.Context(), makeBlocked(proactive.HerdrCoreTerminalChanged, 4, 4500, "Apply migration?", "Still waiting...")); err != nil {
		t.Fatalf("repeated terminal_changed blocked heartbeat: %v", err)
	}
	if got := countPushJobs(); got != 1 {
		t.Fatalf("push jobs after repeated blocked heartbeats = %d, want 1", got)
	}

	// Verify the enqueued job payload and deliver it end-to-end through mobilepush.Worker.
	var rawArgs []byte
	if err := pool.QueryRow(t.Context(),
		`SELECT args FROM river_job WHERE kind='mobile.push.terminal_blocked' AND args->>'tenant_id'=$1 ORDER BY id ASC LIMIT 1`,
		acmeTenant,
	).Scan(&rawArgs); err != nil {
		t.Fatalf("read enqueued push job args: %v", err)
	}
	var jobArgs mobilepush.TerminalBlockedArgs
	if err := json.Unmarshal(rawArgs, &jobArgs); err != nil {
		t.Fatalf("unmarshal TerminalBlockedArgs: %v", err)
	}
	if jobArgs.TenantID != acmeTenant || jobArgs.RoomID != roomID ||
		jobArgs.TerminalID != computerID+"/vps/t7" ||
		jobArgs.EventID != computerID+"/vps/t7/4/4000" ||
		jobArgs.Turn != "blocked" {
		t.Fatalf("unexpected enqueued TerminalBlockedArgs: %+v", jobArgs)
	}
	pushWorker := mobilepush.NewWorker(pool, "0123456789abcdef0123456789abcdef", pushSrv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)), nil)
	if err := pushWorker.NotifyBlockedTerminal(t.Context(), mobilepush.BlockedTerminalEvent(jobArgs)); err != nil {
		t.Fatalf("NotifyBlockedTerminal: %v", err)
	}
	pushMu.Lock()
	deliveredCount := len(delivered)
	var firstDelivered pushPayload
	if deliveredCount > 0 {
		firstDelivered = delivered[0]
	}
	pushMu.Unlock()
	if deliveredCount != 1 || firstDelivered.Grant != "grant-herdr-test" ||
		firstDelivered.Kind != mobilepush.KindTerminalBlocked ||
		firstDelivered.Handle.RoomID != mobilepush.SanitizeHandleID(roomID, "needs_you") {
		t.Fatalf("unexpected delivered push: count=%d first=%+v", deliveredCount, firstDelivered)
	}

	// Leaving blocked (running) clears the alert without enqueuing a push.
	if err := svc.EnqueueHerdrCoreEvent(t.Context(), proactive.HerdrCoreReport{
		ComputerID: computerID,
		Kind:       proactive.HerdrCoreTerminalChanged,
		Address:    "vps/t7",
		Turn:       4,
		StatusMs:   4900,
		Status:     &proactive.HerdrCoreStatus{State: "running"},
	}); err != nil {
		t.Fatalf("leave blocked: %v", err)
	}
	if got := countPushJobs(); got != 1 {
		t.Fatalf("push jobs after leaving blocked = %d, want 1", got)
	}

	// Re-entering blocked notifies cleanly again.
	if err := svc.EnqueueHerdrCoreEvent(t.Context(), makeBlocked(proactive.HerdrCoreAgentBlocked, 5, 5000, "Restart service?", "Restart? [y/N]")); err != nil {
		t.Fatalf("re-enter blocked: %v", err)
	}
	if got := countPushJobs(); got != 2 {
		t.Fatalf("push jobs after re-entering blocked = %d, want 2", got)
	}

	// Leaving via agent_finished and re-entering via terminal_changed(blocked) also notifies once.
	if err := svc.EnqueueHerdrCoreEvent(t.Context(), proactive.HerdrCoreReport{
		ComputerID: computerID,
		Kind:       proactive.HerdrCoreAgentFinished,
		Address:    "vps/t7",
		Turn:       5,
		StatusMs:   5500,
		Status:     &proactive.HerdrCoreStatus{State: "idle"},
	}); err != nil {
		t.Fatalf("finish blocked terminal: %v", err)
	}
	if err := svc.EnqueueHerdrCoreEvent(t.Context(), makeBlocked(proactive.HerdrCoreTerminalChanged, 6, 6000, "Approve tag?", "Tag? [y/N]")); err != nil {
		t.Fatalf("re-enter via terminal_changed: %v", err)
	}
	if got := countPushJobs(); got != 3 {
		t.Fatalf("push jobs after second re-entry = %d, want 3", got)
	}
}
