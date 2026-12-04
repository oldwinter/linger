package taskdelegation

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
)

func TestSpecialistDelegationSecurityAndRacePostgreSQL(t *testing.T) {
	databaseURL := os.Getenv("TEAMHUB_AGENT_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("TEAMHUB_AGENT_TEST_DATABASE_URL is not set")
	}
	connCfg, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parse TEAMHUB_AGENT_TEST_DATABASE_URL: %v", err)
	}
	if !strings.HasSuffix(connCfg.Database, "_test") {
		t.Fatalf("refusing non-test database %q (expected *_test)", connCfg.Database)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	poolCfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parse pool config: %v", err)
	}
	poolCfg.MaxConns = 16
	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		t.Fatalf("open pool: %v", err)
	}
	defer pool.Close()

	fx := newTaskDelegationPostgresFixture(t, ctx, pool)

	t.Run("idempotency hash covers AssigneeAgentID and rejects mismatched specialist retries", func(t *testing.T) {
		inv := delegationTestInvocation("idem-spec", fx.suffix)
		roomCtx := agentauth.WithTarget(ctx, "room", fx.originRoomID)

		first, err := fx.service.Create(roomCtx, fx.coordToken, CreateInput{
			InvocationID: inv,
			Name:         "Audit gateway",
			Requirement:  "Check specialist idempotency boundaries.",
			AgentID:      fx.specAActorID,
		})
		if err != nil || first.TaskID == "" || first.AssigneeAgentID != fx.specAActorID || first.Replay {
			t.Fatalf("first Create: res=%+v err=%v", first, err)
		}

		// Exact retry replays cleanly.
		replay, err := fx.service.Create(roomCtx, fx.coordToken, CreateInput{
			InvocationID: inv,
			Name:         "Audit gateway",
			Requirement:  "Check specialist idempotency boundaries.",
			AgentID:      fx.specAActorID,
		})
		if err != nil || !replay.Replay || replay.TaskID != first.TaskID || replay.AssigneeAgentID != fx.specAActorID {
			t.Fatalf("replay Create: res=%+v err=%v", replay, err)
		}

		// Reusing the same invocation with a different specialist or self must return ErrIdempotencyConflict.
		for _, otherTarget := range []string{fx.specBActorID, "", "self", fx.coordActorID} {
			if _, err := fx.service.Create(roomCtx, fx.coordToken, CreateInput{
				InvocationID: inv,
				Name:         "Audit gateway",
				Requirement:  "Check specialist idempotency boundaries.",
				AgentID:      otherTarget,
			}); !errors.Is(err, ErrIdempotencyConflict) {
				t.Fatalf("Create retry with target=%q: err=%v, want ErrIdempotencyConflict", otherTarget, err)
			}
		}

		// Concurrent conflicting retries on a fresh invocation create at most 1 Task.
		raceInv := delegationTestInvocation("idem-race", fx.suffix)
		var wg sync.WaitGroup
		type outcome struct {
			res CreateResult
			err error
		}
		outcomes := make([]outcome, 2)
		targets := []string{fx.specAActorID, fx.specBActorID}
		for i := range 2 {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				res, createErr := fx.service.Create(roomCtx, fx.coordToken, CreateInput{
					InvocationID: raceInv,
					Name:         "Concurrent specialist check",
					Requirement:  "Only one target may win a given invocation_id.",
					AgentID:      targets[idx],
				})
				outcomes[idx] = outcome{res: res, err: createErr}
			}(i)
		}
		wg.Wait()
		wins := 0
		conflicts := 0
		for _, o := range outcomes {
			switch {
			case o.err == nil && !o.res.Replay:
				wins++
			case errors.Is(o.err, ErrIdempotencyConflict):
				conflicts++
			default:
				t.Fatalf("unexpected concurrent idempotency outcome: %+v", o)
			}
		}
		if wins != 1 || conflicts != 1 {
			t.Fatalf("concurrent idempotency race: wins=%d conflicts=%d outcomes=%+v", wins, conflicts, outcomes)
		}
	})

	t.Run("cross-agent Check Send Stop Update isolation", func(t *testing.T) {
		roomCtx := agentauth.WithTarget(ctx, "room", fx.originRoomID)
		otherRoomCtx := agentauth.WithTarget(ctx, "room", fx.otherRoomID)

		created, err := fx.service.Create(roomCtx, fx.coordToken, CreateInput{
			InvocationID: delegationTestInvocation("isolation-create", fx.suffix),
			Name:         "Isolated specialist task",
			Requirement:  "Only the originating Coordinator Meta may manage this Task.",
			AgentID:      fx.specAActorID,
		})
		if err != nil {
			t.Fatalf("Create specialist task: %v", err)
		}

		// Specialist itself (even as member of originRoomID), peer Coordinator
		// in originRoomID, and the same Coordinator from otherRoomID must all
		// receive ErrNotFound on Check, Send, Stop, and Update.
		unauthorized := []struct {
			label string
			ctx   context.Context
			token string
		}{
			{"specialist in origin room", roomCtx, fx.specAToken},
			{"peer coordinator in origin room", roomCtx, fx.peerCoordToken},
			{"coordinator in different room", otherRoomCtx, fx.coordToken},
		}
		stateWaiting := "waiting"
		for _, tc := range unauthorized {
			if _, err := fx.service.Check(tc.ctx, tc.token, created.TaskID); !errors.Is(err, ErrNotFound) {
				t.Fatalf("%s Check err=%v, want ErrNotFound", tc.label, err)
			}
			if _, err := fx.service.Send(tc.ctx, tc.token, SendInput{
				InvocationID: delegationTestInvocation("iso-send-"+tc.label, fx.suffix),
				TaskID:       created.TaskID,
				Message:      "Unauthorized nudge",
			}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("%s Send err=%v, want ErrNotFound", tc.label, err)
			}
			if _, err := fx.service.Stop(tc.ctx, tc.token, delegationTestInvocation("iso-stop-"+tc.label, fx.suffix), created.TaskID); !errors.Is(err, ErrNotFound) {
				t.Fatalf("%s Stop err=%v, want ErrNotFound", tc.label, err)
			}
			if _, err := fx.service.Update(tc.ctx, tc.token, UpdateInput{
				InvocationID: delegationTestInvocation("iso-upd-"+tc.label, fx.suffix),
				TaskID:       created.TaskID,
				State:        &stateWaiting,
			}); !errors.Is(err, ErrNotFound) {
				t.Fatalf("%s Update err=%v, want ErrNotFound", tc.label, err)
			}
		}

		// Dispatch in task mode must also reject targeting self (explicit actor_id).
		if _, err := fx.service.Dispatch(roomCtx, fx.coordToken, DispatchInput{
			InvocationID: delegationTestInvocation("dispatch-self-task", fx.suffix),
			AgentID:      fx.coordActorID,
			Mode:         DispatchModeTask,
			Content:      "Self task dispatch must be rejected.",
		}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("Dispatch(mode=task, self actor) err=%v, want ErrInvalid", err)
		}
	})

	t.Run("revoking specialist blocks Send and races cleanly with Create", func(t *testing.T) {
		roomCtx := agentauth.WithTarget(ctx, "room", fx.originRoomID)
		specID, _ := fx.seedSpecialist(t, ctx, "revokable")

		created, err := fx.service.Create(roomCtx, fx.coordToken, CreateInput{
			InvocationID: delegationTestInvocation("revoke-before-send", fx.suffix),
			Name:         "Revoked specialist task",
			Requirement:  "Will be revoked before follow-up Send.",
			AgentID:      specID,
		})
		if err != nil {
			t.Fatalf("Create before revoke: %v", err)
		}

		// Revoke specialist under tenantmembership.LockAgent (same lock agent deletion uses).
		fx.revokeAgentUnderLock(t, ctx, specID)

		// Follow-up Send must fail closed with ErrForbidden once specialist is revoked.
		if _, err := fx.service.Send(roomCtx, fx.coordToken, SendInput{
			InvocationID: delegationTestInvocation("send-after-revoke", fx.suffix),
			TaskID:       created.TaskID,
			Message:      "Wake revoked specialist",
		}); !errors.Is(err, ErrForbidden) {
			t.Fatalf("Send after specialist revocation: err=%v, want ErrForbidden", err)
		}
		// Coordinator can still inspect (Check) and cancel (Stop) the existing Task.
		if _, err := fx.service.Check(roomCtx, fx.coordToken, created.TaskID); err != nil {
			t.Fatalf("Check after specialist revocation failed: %v", err)
		}
		if _, err := fx.service.Stop(roomCtx, fx.coordToken, delegationTestInvocation("stop-after-revoke", fx.suffix), created.TaskID); err != nil {
			t.Fatalf("Stop after specialist revocation failed: %v", err)
		}

		// Concurrent Create vs specialist revocation under -race must serialize
		// cleanly on tenantmembership.LockAgents with zero deadlocks.
		for round := range 4 {
			raceSpecID, _ := fx.seedSpecialist(t, ctx, fmt.Sprintf("race_%d", round))
			start := make(chan struct{})
			var wg sync.WaitGroup
			var createErr error
			var createRes CreateResult
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				createRes, createErr = fx.service.Create(roomCtx, fx.coordToken, CreateInput{
					InvocationID: delegationTestInvocation(fmt.Sprintf("race-create-%d", round), fx.suffix),
					Name:         "Race specialist create",
					Requirement:  "Must serialize cleanly with specialist revocation.",
					AgentID:      raceSpecID,
				})
			}()
			go func() {
				defer wg.Done()
				<-start
				fx.revokeAgentUnderLock(t, ctx, raceSpecID)
			}()
			close(start)
			wg.Wait()

			if createErr != nil && !errors.Is(createErr, ErrForbidden) {
				t.Fatalf("round %d: unexpected concurrent Create error: %v", round, createErr)
			}
			// If Create won before revocation, subsequent Send must still be blocked post-revocation.
			if createErr == nil && createRes.TaskID != "" {
				if _, err := fx.service.Send(roomCtx, fx.coordToken, SendInput{
					InvocationID: delegationTestInvocation(fmt.Sprintf("race-post-send-%d", round), fx.suffix),
					TaskID:       createRes.TaskID,
					Message:      "Post-revocation wake must fail",
				}); !errors.Is(err, ErrForbidden) {
					t.Fatalf("round %d: post-revocation Send err=%v, want ErrForbidden", round, err)
				}
			}
		}
	})
}

type taskDelegationPostgresFixture struct {
	pool           *pgxpool.Pool
	service        *Service
	suffix         string
	tenantID       string
	sponsorAcctID  string
	sponsorActorID string
	coordActorID   string
	coordMgmtID    string
	coordToken     string
	peerCoordID    string
	peerCoordToken string
	specAActorID   string
	specAToken     string
	specBActorID   string
	originRoomID   string
	otherRoomID    string
}

func newTaskDelegationPostgresFixture(t *testing.T, ctx context.Context, pool *pgxpool.Pool) *taskDelegationPostgresFixture {
	t.Helper()
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	fx := &taskDelegationPostgresFixture{
		pool:           pool,
		service:        New(pool, agentauth.New(pool)),
		suffix:         suffix,
		tenantID:       "tenant_td_" + suffix,
		sponsorAcctID:  "acct_td_" + suffix,
		sponsorActorID: "actor_td_sp_" + suffix,
		coordActorID:   "actor_td_co_" + suffix,
		coordMgmtID:    "agent_td_co_" + suffix,
		peerCoordID:    "actor_td_pc_" + suffix,
		originRoomID:   "room_td_orig_" + suffix,
		otherRoomID:    "room_td_oth_" + suffix,
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin fixture tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `INSERT INTO accounts(id,email,password_hash) VALUES($1,$2,'x')`, fx.sponsorAcctID, "td-"+suffix+"@example.com"); err != nil {
		t.Fatalf("insert account: %v", err)
	}
	if _, err := tx.Exec(ctx, `INSERT INTO actors(id,tenant_id,kind,display_name,account_id) VALUES($1,$2,'human','TD Sponsor',$3)`, fx.sponsorActorID, fx.tenantID, fx.sponsorAcctID); err != nil {
		t.Fatalf("insert sponsor actor: %v", err)
	}
	for _, ag := range []struct {
		actorID, mgmtID, name, handle string
	}{
		{fx.coordActorID, fx.coordMgmtID, "Coordinator", "@td-co-" + suffix},
		{fx.peerCoordID, "agent_td_pc_" + suffix, "Peer Coordinator", "@td-pc-" + suffix},
	} {
		if _, err := tx.Exec(ctx, `INSERT INTO actors(id,tenant_id,kind,display_name,handle) VALUES($1,$2,'agent',$3,$4)`, ag.actorID, fx.tenantID, ag.name, ag.handle); err != nil {
			t.Fatalf("insert agent %s: %v", ag.actorID, err)
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO agent_registrations(
				actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
				created_by_actor_id,agent_type,computer_id,local_runtime_type,workspace_grant_id
			) VALUES($1,$2,$3,'active','Instructions','test-model',$4,'general','comp_td','codex','grant_td')
		`, ag.actorID, fx.tenantID, ag.mgmtID, fx.sponsorActorID); err != nil {
			t.Fatalf("insert agent registration %s: %v", ag.actorID, err)
		}
	}
	for _, roomID := range []string{fx.originRoomID, fx.otherRoomID} {
		if _, err := tx.Exec(ctx, `INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,$3,$4)`, roomID, fx.tenantID, roomID, fx.sponsorActorID); err != nil {
			t.Fatalf("insert room %s: %v", roomID, err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'owner',$3)`, roomID, fx.tenantID, fx.sponsorActorID); err != nil {
			t.Fatalf("insert sponsor room member: %v", err)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'member',$4)`, roomID, fx.tenantID, fx.coordActorID, fx.sponsorActorID); err != nil {
			t.Fatalf("insert coordinator room member: %v", err)
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'member',$4)`, fx.originRoomID, fx.tenantID, fx.peerCoordID, fx.sponsorActorID); err != nil {
		t.Fatalf("insert peer coordinator room member: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit fixture tx: %v", err)
	}

	creds := agentcredential.New(pool)
	coordIssued, err := creds.IssueManaged(ctx, fx.coordMgmtID, "td-coord")
	if err != nil {
		t.Fatalf("issue coord credential: %v", err)
	}
	fx.coordToken = coordIssued.AccessToken
	peerIssued, err := creds.IssueManaged(ctx, "agent_td_pc_"+suffix, "td-peer")
	if err != nil {
		t.Fatalf("issue peer credential: %v", err)
	}
	fx.peerCoordToken = peerIssued.AccessToken

	fx.specAActorID, fx.specAToken = fx.seedSpecialist(t, ctx, "spec_a")
	fx.specBActorID, _ = fx.seedSpecialist(t, ctx, "spec_b")
	// Add specA to originRoomID so cross-agent isolation is proven even when the
	// specialist shares the originating Room with the Coordinator.
	if _, err := pool.Exec(ctx, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES($1,$2,$3,'member',$4)`, fx.originRoomID, fx.tenantID, fx.specAActorID, fx.sponsorActorID); err != nil {
		t.Fatalf("add specA to origin room: %v", err)
	}
	return fx
}

func (fx *taskDelegationPostgresFixture) seedSpecialist(t *testing.T, ctx context.Context, label string) (string, string) {
	t.Helper()
	actorID := "actor_td_" + label + "_" + fx.suffix
	mgmtID := "agent_td_" + label + "_" + fx.suffix
	if _, err := fx.pool.Exec(ctx, `INSERT INTO actors(id,tenant_id,kind,display_name,handle) VALUES($1,$2,'agent',$3,$4)`,
		actorID, fx.tenantID, "Specialist "+label, "@td-"+label+"-"+fx.suffix); err != nil {
		t.Fatalf("insert specialist actor %s: %v", actorID, err)
	}
	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
			created_by_actor_id,agent_type,computer_id,local_runtime_type,workspace_grant_id
		) VALUES($1,$2,$3,'active','Specialist instructions','test-model',$4,'general','comp_td','codex','grant_td')
	`, actorID, fx.tenantID, mgmtID, fx.sponsorActorID); err != nil {
		t.Fatalf("insert specialist registration %s: %v", actorID, err)
	}
	issued, err := agentcredential.New(fx.pool).IssueManaged(ctx, mgmtID, "td-"+label)
	if err != nil {
		t.Fatalf("issue specialist credential %s: %v", actorID, err)
	}
	return actorID, issued.AccessToken
}

func (fx *taskDelegationPostgresFixture) revokeAgentUnderLock(t *testing.T, ctx context.Context, actorID string) {
	t.Helper()
	tx, err := fx.pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin revoke tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	if err := tenantmembership.LockAgent(ctx, queries, actorID); err != nil {
		t.Fatalf("LockAgent(%s): %v", actorID, err)
	}
	if _, err := tx.Exec(ctx, `UPDATE agent_registrations SET status='revoked' WHERE actor_id=$1 AND tenant_id=$2`, actorID, fx.tenantID); err != nil {
		t.Fatalf("revoke agent %s: %v", actorID, err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit revoke tx: %v", err)
	}
}

func delegationTestInvocation(label, suffix string) string {
	sum := sha256.Sum256([]byte("taskdelegation-test:" + label + ":" + suffix))
	return "agent-invocation-sha256:" + hex.EncodeToString(sum[:])
}
