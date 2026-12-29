package integration_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubIMCollab struct{}

func (stubIMCollab) OpenAnotherMeChannel(context.Context, string, string, httpapi.RoomChannel, string) (collaboration.DirectRoom, error) {
	return collaboration.DirectRoom{}, pgx.ErrNoRows
}

func (stubIMCollab) CreateMessage(context.Context, string, string, httpapi.MessageCreateRequest, collaboration.MessageContent, string) (idempotency.Result, error) {
	return idempotency.Result{}, nil
}

func (stubIMCollab) ListMessages(context.Context, string, string, collaboration.Page, collaboration.MessageReadStages) (httpapi.MessagePage, error) {
	return httpapi.MessagePage{}, nil
}

func (stubIMCollab) ListRoomEvents(context.Context, string, string, int64, int32) (collaboration.RoomEventPage, error) {
	return collaboration.RoomEventPage{}, nil
}

type stubIMNodeClient struct {
	mu          sync.Mutex
	revokeErr   error
	revokeCalls []string
}

func (n *stubIMNodeClient) Plugins(context.Context) ([]imchannel.Plugin, error) { return nil, nil }
func (n *stubIMNodeClient) Reconcile(context.Context) (int, error)              { return 0, nil }
func (n *stubIMNodeClient) RevokeBinding(_ context.Context, bindingID, _ string) error {
	n.mu.Lock()
	n.revokeCalls = append(n.revokeCalls, bindingID)
	err := n.revokeErr
	n.mu.Unlock()
	return err
}

func (n *stubIMNodeClient) calls() []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]string(nil), n.revokeCalls...)
}
func (n *stubIMNodeClient) WakeRoom(context.Context, string) error { return nil }
func (n *stubIMNodeClient) StartPairing(context.Context, string, *imchannel.ChannelTarget) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}
func (n *stubIMNodeClient) PollPairing(context.Context, string) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}
func (n *stubIMNodeClient) SubmitPairingVerifyCode(context.Context, string, string) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}
func (n *stubIMNodeClient) TestChannel(context.Context, string, map[string]any, map[string]any) (imchannel.NodeTestResult, error) {
	return imchannel.NodeTestResult{OK: true, BotID: "990011", BotUsername: "pg_atomicity_bot"}, nil
}

type barrierIMQueries struct {
	*store.Queries
	beforeTx func()
	txBegan  atomic.Int32
}

func (b *barrierIMQueries) BeginIMChannelTx(ctx context.Context) (pgx.Tx, bool, error) {
	if b.beforeTx != nil {
		b.beforeTx()
	}
	b.txBegan.Add(1)
	return b.Queries.BeginIMChannelTx(ctx)
}

func TestIMChannelPostgresPendingRevokeAndRuntimeStateCAS(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	ctx := t.Context()

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	t.Cleanup(pool.Close)

	var humanActorID, tenantID, accountID string
	if err := pool.QueryRow(
		ctx,
		`SELECT id, tenant_id, account_id FROM actors WHERE kind = 'human' AND account_id IS NOT NULL ORDER BY id LIMIT 1`,
	).Scan(&humanActorID, &tenantID, &accountID); err != nil {
		t.Fatalf("lookup seeded human actor: %v", err)
	}

	queries := store.New(pool)
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x33}, 32)))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}

	// Seed an enabled Telegram binding directly in PostgreSQL so we exercise
	// real migration 01014 tables, CTE transactions, and JSONB CAS clauses.
	bindingID := "imc_pg_cas_1"
	sealed, err := box.Seal([]byte(`{"bot_token":"990011:AAH_pg_cas_secret"}`))
	if err != nil {
		t.Fatalf("seal credentials: %v", err)
	}
	_, err = queries.UpsertConfiguredIMChannelBinding(ctx, store.UpsertConfiguredIMChannelBindingParams{
		ID:                bindingID,
		TenantID:          tenantID,
		AccountID:         accountID,
		HumanActorID:      humanActorID,
		Provider:          "telegram",
		SealedCredentials: sealed,
		ConfigJson:        []byte(`{"bot_id":"990011","bot_username":"pg_atomicity_bot"}`),
		OutboundRoomID:    pgtype.Text{String: "room_pg_cas", Valid: true},
		OutboundRoomSeq:   0,
		PairingCodeHash:   "hash_pg_cas",
		PairingExpiresAt:  pgtype.Timestamptz{Time: time.Now().UTC().Add(10 * time.Minute), Valid: true},
	})
	if err != nil {
		t.Fatalf("UpsertConfiguredIMChannelBinding: %v", err)
	}

	node1 := &stubIMNodeClient{revokeErr: errors.New("node unreachable")}
	svc1 := imchannel.New(queries, nil, nil, box, node1, nil)

	// 1. PostgreSQL SQL CAS (P1-C): commit Q2 (currentIndex=1, stepIndex=1, messageId=701).
	q2Card := map[string]any{
		"kind":             "question",
		"decisionId":       "dec_pg_cas",
		"version":          1,
		"currentIndex":     1,
		"cardStateVersion": 2,
		"title":            "Deploy",
		"questions":        []any{},
		"answers":          map[string]any{"q1": "staging"},
	}
	q2Ref := map[string]any{
		"tag":                "tag_pg",
		"decisionId":         "dec_pg_cas",
		"kind":               "question",
		"version":            1,
		"stepIndex":          1,
		"cardStateVersion":   2,
		"messageId":          701,
		"selectedCheckboxes": []any{},
	}
	if err := svc1.ReportStatus(ctx, bindingID, imchannel.StatusUpdate{
		PendingCard:       q2Card,
		AdapterStatePatch: map[string]any{"active_card_ref": q2Ref},
		TouchInbound:      true,
	}); err != nil {
		t.Fatalf("ReportStatus Q2: %v", err)
	}

	// Delayed Q1 update (currentIndex=0, stepIndex=0, messageId=700) MUST be rejected with ErrStaleCardState / ErrConflict.
	roomID := "room_pg_cas"
	seq1 := int64(1)
	q1Card := map[string]any{
		"kind":             "question",
		"decisionId":       "dec_pg_cas",
		"version":          1,
		"currentIndex":     0,
		"cardStateVersion": 1,
		"title":            "Deploy",
		"questions":        []any{},
		"answers":          map[string]any{},
	}
	q1Ref := map[string]any{
		"tag":                "tag_pg",
		"decisionId":         "dec_pg_cas",
		"kind":               "question",
		"version":            1,
		"stepIndex":          0,
		"cardStateVersion":   1,
		"messageId":          700,
		"selectedCheckboxes": []any{},
	}
	err = svc1.ReportStatus(ctx, bindingID, imchannel.StatusUpdate{
		OutboundRoomID:    &roomID,
		OutboundRoomSeq:   &seq1,
		PendingCard:       q1Card,
		AdapterStatePatch: map[string]any{"active_card_ref": q1Ref},
		TouchOutbound:     true,
	})
	if !errors.Is(err, imchannel.ErrStaleCardState) || !errors.Is(err, imchannel.ErrConflict) {
		t.Fatalf("delayed Q1 ReportStatus error = %v, want ErrStaleCardState / ErrConflict", err)
	}

	// Verify PostgreSQL row still holds Q2 and Q2's active_card_ref untouched.
	row, err := queries.GetIMChannelBindingByID(ctx, bindingID)
	if err != nil {
		t.Fatalf("GetIMChannelBindingByID: %v", err)
	}
	var persistedCard map[string]any
	if err := json.Unmarshal(row.PendingCardJson, &persistedCard); err != nil {
		t.Fatalf("unmarshal pending_card_json: %v", err)
	}
	if persistedCard["currentIndex"] != float64(1) {
		t.Fatalf("persisted pending_card currentIndex = %v, want 1", persistedCard["currentIndex"])
	}
	var persistedState map[string]any
	if err := json.Unmarshal(row.AdapterStateJson, &persistedState); err != nil {
		t.Fatalf("unmarshal adapter_state_json: %v", err)
	}
	persistedRef, _ := persistedState["active_card_ref"].(map[string]any)
	if persistedRef["stepIndex"] != float64(1) || persistedRef["messageId"] != float64(701) {
		t.Fatalf("persisted active_card_ref = %+v, want stepIndex=1 messageId=701", persistedRef)
	}

	// 2. Transactional Disconnect + durable im_channel_pending_revokes across Service restart (P1-A).
	if err := svc1.Disconnect(ctx, tenantID, humanActorID, "telegram"); !errors.Is(err, imchannel.ErrRevokeSyncPending) {
		t.Fatalf("first Disconnect error = %v, want ErrRevokeSyncPending", err)
	}

	// Brand-new Service instance (empty in-memory state) retries Disconnect against PostgreSQL.
	node2 := &stubIMNodeClient{revokeErr: errors.New("still down")}
	svc2 := imchannel.New(queries, nil, nil, box, node2, nil)
	if err := svc2.Disconnect(ctx, tenantID, humanActorID, "telegram"); !errors.Is(err, imchannel.ErrRevokeSyncPending) {
		t.Fatalf("restarted Disconnect while failing error = %v, want ErrRevokeSyncPending", err)
	}
	if got := node2.calls(); len(got) == 0 || got[0] != bindingID {
		t.Fatalf("node2 revokeCalls = %v, want [%s]", got, bindingID)
	}

	// Brand-new Service instance #3 succeeds when Node recovers -> deletes durable pending revoke and returns nil.
	node3 := &stubIMNodeClient{}
	svc3 := imchannel.New(queries, nil, nil, box, node3, nil)
	if err := svc3.Disconnect(ctx, tenantID, humanActorID, "telegram"); err != nil {
		t.Fatalf("confirmed restarted Disconnect error = %v, want nil", err)
	}
	if got := node3.calls(); len(got) != 1 || got[0] != bindingID {
		t.Fatalf("node3 revokeCalls = %v, want [%s]", got, bindingID)
	}
	remaining, err := queries.ListIMChannelPendingRevokesForActor(ctx, store.ListIMChannelPendingRevokesForActorParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
		Provider:     "telegram",
	})
	if err != nil {
		t.Fatalf("ListIMChannelPendingRevokesForActor: %v", err)
	}
	if len(remaining) != 0 {
		t.Fatalf("expected 0 pending revokes after confirmation, got %d", len(remaining))
	}

	// Subsequent Disconnect returns ErrNotFound once both binding and pending revoke are cleared.
	if err := svc3.Disconnect(ctx, tenantID, humanActorID, "telegram"); !errors.Is(err, imchannel.ErrNotFound) {
		t.Fatalf("post-confirm Disconnect error = %v, want ErrNotFound", err)
	}

	// 3. Round-6 P1-3 (Real PG SQL cross-room strict CAS): R1 -> R2 (Q2) -> delayed R1 Q1 rejected with 409!
	pgCrossID := "imc_pg_cross_room_1"
	roomR1 := "room_pg_r1"
	roomR2 := "room_pg_r2"
	_, err = queries.UpsertConfiguredIMChannelBinding(ctx, store.UpsertConfiguredIMChannelBindingParams{
		ID:                pgCrossID,
		TenantID:          tenantID,
		AccountID:         accountID,
		HumanActorID:      humanActorID,
		Provider:          "telegram",
		SealedCredentials: sealed,
		ConfigJson:        []byte(`{"bot_id":"990011","bot_username":"pg_atomicity_bot"}`),
		OutboundRoomID:    pgtype.Text{String: roomR1, Valid: true},
		OutboundRoomSeq:   1,
		PairingCodeHash:   "hash_pg_cross",
		PairingExpiresAt:  pgtype.Timestamptz{Time: time.Now().UTC().Add(10 * time.Minute), Valid: true},
	})
	if err != nil {
		t.Fatalf("seed cross-room binding: %v", err)
	}
	seq0 := int64(0)
	// Unproven cross-room write to R2 without ExpectedOutboundRoomID OR without ExpectedOutboundRoomEpoch MUST fail with ErrStaleCardState.
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		OutboundRoomID:   &roomR2,
		OutboundRoomSeq:  &seq0,
		ClearPendingCard: true,
	}); !errors.Is(err, imchannel.ErrStaleCardState) {
		t.Fatalf("unproven PG room switch error = %v, want ErrStaleCardState", err)
	}
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		ExpectedOutboundRoomID: &roomR1,
		OutboundRoomID:         &roomR2,
		OutboundRoomSeq:        &seq0,
		ClearPendingCard:       true,
	}); !errors.Is(err, imchannel.ErrStaleCardState) {
		t.Fatalf("PG room-only switch omitting ExpectedOutboundRoomEpoch error = %v, want ErrStaleCardState", err)
	}
	// Proven R1 -> R2 switch with ExpectedOutboundRoomID="room_pg_r1" and epoch=0 succeeds and bumps epoch to 1.
	epoch0 := int64(0)
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		ExpectedOutboundRoomID:    &roomR1,
		ExpectedOutboundRoomEpoch: &epoch0,
		OutboundRoomID:            &roomR2,
		OutboundRoomSeq:           &seq0,
		ClearPendingCard:          true,
		AdapterStatePatch:         map[string]any{"active_card_ref": nil},
	}); err != nil {
		t.Fatalf("proven PG room switch R1->R2: %v", err)
	}
	epoch1 := int64(1)
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		OutboundRoomID:            &roomR2,
		OutboundRoomSeq:           &seq1,
		ExpectedOutboundRoomEpoch: &epoch1,
		PendingCard:               q2Card,
		AdapterStatePatch:         map[string]any{"active_card_ref": q2Ref},
		TouchInbound:              true,
	}); err != nil {
		t.Fatalf("PG R2 Q2 commit: %v", err)
	}
	// Delayed R1 Q1 write-back MUST return 409 ErrStaleCardState and preserve R2's Q2 and active_card_ref!
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		OutboundRoomID:    &roomR1,
		OutboundRoomSeq:   &seq1,
		PendingCard:       q1Card,
		AdapterStatePatch: map[string]any{"active_card_ref": q1Ref},
		TouchOutbound:     true,
	}); !errors.Is(err, imchannel.ErrStaleCardState) {
		t.Fatalf("late PG R1 Q1 write error = %v, want ErrStaleCardState", err)
	}
	crossRow, err := queries.GetIMChannelBindingByID(ctx, pgCrossID)
	if err != nil {
		t.Fatalf("GetIMChannelBindingByID(pgCrossID): %v", err)
	}
	if crossRow.OutboundRoomID.String != roomR2 || crossRow.OutboundRoomEpoch != 1 {
		t.Fatalf("PG crossRow room=%q epoch=%d, want %q epoch=1", crossRow.OutboundRoomID.String, crossRow.OutboundRoomEpoch, roomR2)
	}
	var crossCard map[string]any
	if err := json.Unmarshal(crossRow.PendingCardJson, &crossCard); err != nil || crossCard["currentIndex"] != float64(1) {
		t.Fatalf("PG R2 Q2 card corrupted after late R1 write: %s", string(crossRow.PendingCardJson))
	}
	// Round-7 P1-1 (Real PG ABA): switch R2 (epoch 1) -> R1 (epoch 2), then reject late R1 -> R2
	// requests carrying ExpectedOutboundRoomID="room_pg_r1" alone (no epoch) OR stale epoch=0!
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		ExpectedOutboundRoomID:    &roomR2,
		ExpectedOutboundRoomEpoch: &epoch1,
		OutboundRoomID:            &roomR1,
		OutboundRoomSeq:           &seq0,
		ClearPendingCard:          true,
		AdapterStatePatch:         map[string]any{"active_card_ref": nil},
	}); err != nil {
		t.Fatalf("PG proven switch R2->R1: %v", err)
	}
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		ExpectedOutboundRoomID: &roomR1,
		OutboundRoomID:         &roomR2,
		OutboundRoomSeq:        &seq0,
		ClearPendingCard:       true,
	}); !errors.Is(err, imchannel.ErrStaleCardState) {
		t.Fatalf("PG ABA R1->R2 without epoch error = %v, want ErrStaleCardState", err)
	}
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		ExpectedOutboundRoomID:    &roomR1,
		ExpectedOutboundRoomEpoch: &epoch0,
		OutboundRoomID:            &roomR2,
		OutboundRoomSeq:           &seq0,
		ClearPendingCard:          true,
	}); !errors.Is(err, imchannel.ErrStaleCardState) {
		t.Fatalf("PG ABA R1->R2 with stale epoch=0 error = %v, want ErrStaleCardState", err)
	}
	pgAbaRow, err := queries.GetIMChannelBindingByID(ctx, pgCrossID)
	if err != nil {
		t.Fatalf("GetIMChannelBindingByID(pgCrossID after ABA): %v", err)
	}
	if pgAbaRow.OutboundRoomID.String != roomR1 || pgAbaRow.OutboundRoomEpoch != 2 {
		t.Fatalf("PG ABA row room=%q epoch=%d, want %q epoch=2", pgAbaRow.OutboundRoomID.String, pgAbaRow.OutboundRoomEpoch, roomR1)
	}
	// Real PG initial NULL -> room_pg_r1 assignment also mandates dual-field CAS.
	if _, err := pool.Exec(ctx, `UPDATE im_channel_bindings SET outbound_room_id = NULL, outbound_room_epoch = 0 WHERE id = $1`, pgCrossID); err != nil {
		t.Fatalf("reset outbound_room_id NULL in PG: %v", err)
	}
	emptyRoom := ""
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		ExpectedOutboundRoomID: &emptyRoom,
		OutboundRoomID:         &roomR1,
		OutboundRoomSeq:        &seq0,
	}); !errors.Is(err, imchannel.ErrStaleCardState) {
		t.Fatalf("PG initial room assign omitting epoch error = %v, want ErrStaleCardState", err)
	}
	if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
		ExpectedOutboundRoomID:    &emptyRoom,
		ExpectedOutboundRoomEpoch: &epoch0,
		OutboundRoomID:            &roomR1,
		OutboundRoomSeq:           &seq0,
	}); err != nil {
		t.Fatalf("PG initial room assign with dual-field CAS failed: %v", err)
	}

	// 3b. Codex Round 4 (Real PG SQL): WAL-identity CAS, monotonic cooldown restore/GREATEST,
	// expired cooldown normalization on non-cooldown status, and runtime_cleared result.
	{
		walDecisionA := "dec_pg_r4_wal_A"
		walSourceA := "ext_pg_r4_A"
		walStep1 := int64(1)
		cardB := map[string]any{
			"kind":       "approval",
			"decisionId": "dec_pg_r4_card_B",
			"version":    1,
			"title":      "Card B",
		}
		// Seed WAL A on pgCrossID.
		if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
			AdapterStatePatch: map[string]any{
				"pending_question_delivery": map[string]any{
					"phase":            "dispatching_question",
					"decisionId":       walDecisionA,
					"sourceExternalId": walSourceA,
					"stepIndex":        1,
					"sentChunks":       1,
				},
			},
		}); err != nil {
			t.Fatalf("PG seed WAL A: %v", err)
		}
		// Matching WAL-identity CAS succeeds.
		if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
			ExpectedQuestionWalDecisionID:       &walDecisionA,
			ExpectedQuestionWalSourceExternalID: &walSourceA,
			ExpectedQuestionWalStepIndex:        &walStep1,
			AdapterStatePatch: map[string]any{
				"pending_question_delivery": map[string]any{
					"phase":            "dispatching_question",
					"decisionId":       walDecisionA,
					"sourceExternalId": walSourceA,
					"stepIndex":        1,
					"sentChunks":       1,
					"inFlightChunk":    1,
				},
			},
		}); err != nil {
			t.Fatalf("PG matching WAL-identity CAS failed: %v", err)
		}
		// Card B clears WAL A and installs Card B.
		if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
			PendingCard: cardB,
			AdapterStatePatch: map[string]any{
				"pending_question_delivery": nil,
			},
		}); err != nil {
			t.Fatalf("PG Card B install failed: %v", err)
		}
		// Late Card A commit with WAL-identity CAS MUST fail with ErrStaleCardState and preserve Card B.
		if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
			ExpectedQuestionWalDecisionID:       &walDecisionA,
			ExpectedQuestionWalSourceExternalID: &walSourceA,
			ExpectedQuestionWalStepIndex:        &walStep1,
			PendingCard:                         q2Card,
			AdapterStatePatch:                   map[string]any{"pending_question_delivery": nil},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG stale WAL-identity CAS after Card B error = %v, want ErrStaleCardState", err)
		}
		rowAfterWalCas, err := queries.GetIMChannelBindingByID(ctx, pgCrossID)
		if err != nil {
			t.Fatalf("GetIMChannelBindingByID after WAL CAS: %v", err)
		}
		var cardAfterWalCas map[string]any
		if err := json.Unmarshal(rowAfterWalCas.PendingCardJson, &cardAfterWalCas); err != nil || cardAfterWalCas["decisionId"] != "dec_pg_r4_card_B" {
			t.Fatalf("PG Card B overwritten after rejected WAL CAS: %s", string(rowAfterWalCas.PendingCardJson))
		}
		// Monotonic cooldown restore & GREATEST: T3 > T2 -> late T2 restore MUST NOT shorten T3!
		cooldownStatus := "cooldown"
		rateErr := "DISCORD_RATE_LIMITED"
		t2 := time.Now().UTC().Add(30 * time.Second).Truncate(time.Microsecond)
		t3 := time.Now().UTC().Add(2 * time.Minute).Truncate(time.Microsecond)
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:    &cooldownStatus,
			RuntimeErrorCode: &rateErr,
			CooldownUntil:    &t3,
		}); err != nil {
			t.Fatalf("PG set T3 cooldown: %v", err)
		}
		resT2, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:            &cooldownStatus,
			RuntimeErrorCode:         &rateErr,
			CooldownUntil:            &t2,
			MonotonicCooldownRestore: true,
		})
		if err != nil {
			t.Fatalf("PG monotonic T2 restore: %v", err)
		}
		if resT2.CooldownUntil == nil || !resT2.CooldownUntil.Equal(t3) {
			t.Fatalf("PG monotonic T2 shortened T3: got %v, want %v", resT2.CooldownUntil, t3)
		}
		// Transition cleanly back to connected, then enter an expired cooldown to prove
		// writing a non-cooldown network error normalizes expired cooldown_until <= now() to NULL in SQL!
		connStatus := "connected"
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:  &connStatus,
			ClearErrorCode: true,
			ClearCooldown:  true,
		}); err != nil {
			t.Fatalf("PG reset to connected before expired cooldown test: %v", err)
		}
		expiredT := time.Now().UTC().Add(-10 * time.Second).Truncate(time.Microsecond)
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:    &cooldownStatus,
			RuntimeErrorCode: &rateErr,
			CooldownUntil:    &expiredT,
		}); err != nil {
			t.Fatalf("PG set expired cooldown: %v", err)
		}
		errStatus := "error"
		netErr := "DISCORD_NETWORK_ERROR"
		resErr, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:    &errStatus,
			RuntimeErrorCode: &netErr,
		})
		if err != nil {
			t.Fatalf("PG write network error after expired cooldown: %v", err)
		}
		if resErr.RuntimeStatus != "error" || resErr.CooldownUntil != nil {
			t.Fatalf("PG expired cooldown not normalized on network error: %+v", resErr)
		}
		// Conditional runtime clear miss returns runtime_cleared=false + authoritative snapshot;
		// exact-snapshot retry returns runtime_cleared=true and clears to connected!
		wrongStatus := "starting"
		missRes, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:           &connStatus,
			ClearErrorCode:          true,
			ClearCooldown:           true,
			ConditionalRuntimeClear: true,
			ExpectedRuntimeStatus:   &wrongStatus,
			ExpectedCooldownAbsent:  true,
		})
		if err != nil {
			t.Fatalf("PG conditional clear miss: %v", err)
		}
		if missRes.RuntimeCleared || missRes.RuntimeStatus != "error" || missRes.RuntimeErrorCode != netErr {
			t.Fatalf("PG conditional clear miss unexpected result: %+v", missRes)
		}
		hitRes, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:            &connStatus,
			ClearErrorCode:           true,
			ClearCooldown:            true,
			ConditionalRuntimeClear:  true,
			ExpectedRuntimeStatus:    &missRes.RuntimeStatus,
			ExpectedRuntimeErrorCode: &missRes.RuntimeErrorCode,
			ExpectedCooldownAbsent:   true,
		})
		if err != nil {
			t.Fatalf("PG conditional clear exact retry: %v", err)
		}
		if !hitRes.RuntimeCleared || hitRes.RuntimeStatus != "connected" || hitRes.RuntimeErrorCode != "" || hitRes.CooldownUntil != nil {
			t.Fatalf("PG conditional clear exact retry failed: %+v", hitRes)
		}
		// R5-P2-1 (Real PG): active future 429 cooldown T3 (> now()) MUST NOT be cleared or
		// overwritten by a late DISCORD_NETWORK_ERROR (neither unconditional ClearCooldown=true
		// nor stale conditional_runtime_clear).
		t3Active := time.Now().UTC().Add(2 * time.Minute).Truncate(time.Microsecond)
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:    &cooldownStatus,
			RuntimeErrorCode: &rateErr,
			CooldownUntil:    &t3Active,
		}); err != nil {
			t.Fatalf("PG seed active T3: %v", err)
		}
		latePgUncond, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:    &errStatus,
			RuntimeErrorCode: &netErr,
			ClearCooldown:    true,
		})
		if err != nil {
			t.Fatalf("PG late unconditional network error: %v", err)
		}
		if latePgUncond.RuntimeStatus != "cooldown" || latePgUncond.RuntimeErrorCode != rateErr || latePgUncond.CooldownUntil == nil || !latePgUncond.CooldownUntil.Equal(t3Active) {
			t.Fatalf("PG late unconditional network error clobbered active T3: %+v", latePgUncond)
		}
		latePgCond, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:           &errStatus,
			RuntimeErrorCode:        &netErr,
			ClearCooldown:           true,
			ConditionalRuntimeClear: true,
			ExpectedCooldownAbsent:  true,
		})
		if err != nil {
			t.Fatalf("PG late conditional network error: %v", err)
		}
		if latePgCond.RuntimeCleared || latePgCond.RuntimeStatus != "cooldown" || latePgCond.RuntimeErrorCode != rateErr || latePgCond.CooldownUntil == nil || !latePgCond.CooldownUntil.Equal(t3Active) {
			t.Fatalf("PG late conditional network error clobbered active T3: %+v", latePgCond)
		}
		// R6-P1-3 (Real PG): decision-scoped card clear (clear_pending_card_decision_id set)
		// MUST NEVER switch outbound_room_id back to an older room or wipe Card B even with matching room/epoch CAS.
		curPgRow, err := queries.GetIMChannelBindingByID(ctx, pgCrossID)
		if err != nil {
			t.Fatalf("GetIMChannelBindingByID before R6-P1-3: %v", err)
		}
		oldRoom := "room_pg_r6_stale_old"
		curRoom := curPgRow.OutboundRoomID.String
		curEpoch := curPgRow.OutboundRoomEpoch
		staleDecID := "dec_pg_r6_stale_q1"
		if err := svc3.ReportStatus(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:             &oldRoom,
			ExpectedOutboundRoomID:     &curRoom,
			ExpectedOutboundRoomEpoch:  &curEpoch,
			ClearPendingCard:           true,
			ClearPendingCardDecisionID: &staleDecID,
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R6-P1-3 expected ErrStaleCardState on cross-room decision-scoped clear, got %v", err)
		}
		afterR6Row, err := queries.GetIMChannelBindingByID(ctx, pgCrossID)
		if err != nil {
			t.Fatalf("GetIMChannelBindingByID after R6-P1-3: %v", err)
		}
		if afterR6Row.OutboundRoomID.String != curRoom || afterR6Row.OutboundRoomEpoch != curEpoch {
			t.Fatalf("PG R6-P1-3 mutated room/epoch: got (%q, %d), want (%q, %d)", afterR6Row.OutboundRoomID.String, afterR6Row.OutboundRoomEpoch, curRoom, curEpoch)
		}
		var cardAfterR6 map[string]any
		if err := json.Unmarshal(afterR6Row.PendingCardJson, &cardAfterR6); err != nil || cardAfterR6["decisionId"] != "dec_pg_r4_card_B" {
			t.Fatalf("PG R6-P1-3 wiped Card B: %s", string(afterR6Row.PendingCardJson))
		}

		// R7-P2-1 (Real PG): no-cooldown READY clear and its 503 retries MUST atomically reject
		// (runtime_cleared=false) and never wipe newly written DISCORD_DM_BLOCKED.
		dmBlockedErr := "DISCORD_DM_BLOCKED"
		emptyErr := ""
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			RuntimeStatus:    &errStatus,
			RuntimeErrorCode: &dmBlockedErr,
			ClearCooldown:    true,
		}); err != nil {
			t.Fatalf("PG seed DISCORD_DM_BLOCKED: %v", err)
		}
		for _, tc := range []struct {
			name   string
			update imchannel.StatusUpdate
		}{
			{
				name: "pg_exact_starting_empty_ready_retry",
				update: imchannel.StatusUpdate{
					RuntimeStatus:            &connStatus,
					ClearErrorCode:           true,
					ClearCooldown:            true,
					ConditionalRuntimeClear:  true,
					ExpectedRuntimeStatus:    &wrongStatus,
					ExpectedRuntimeErrorCode: &emptyErr,
					ExpectedCooldownAbsent:   true,
				},
			},
			{
				name: "pg_legacy_cooldown_absent_only_ready_retry",
				update: imchannel.StatusUpdate{
					RuntimeStatus:           &connStatus,
					ClearErrorCode:          true,
					ClearCooldown:           true,
					ConditionalRuntimeClear: true,
					ExpectedCooldownAbsent:  true,
				},
			},
			{
				name: "pg_stale_network_error_snapshot_ready_retry",
				update: imchannel.StatusUpdate{
					RuntimeStatus:            &connStatus,
					ClearErrorCode:           true,
					ClearCooldown:            true,
					ConditionalRuntimeClear:  true,
					ExpectedRuntimeStatus:    &errStatus,
					ExpectedRuntimeErrorCode: &netErr,
					ExpectedCooldownAbsent:   true,
				},
			},
		} {
			resR7, err := svc3.ReportStatusWithResult(ctx, pgCrossID, tc.update)
			if err != nil {
				t.Fatalf("%s: ReportStatusWithResult error = %v", tc.name, err)
			}
			if resR7.RuntimeCleared || resR7.RuntimeStatus != "error" || resR7.RuntimeErrorCode != dmBlockedErr || resR7.CooldownUntil != nil {
				t.Fatalf("%s: PG READY clear clobbered DISCORD_DM_BLOCKED: %+v", tc.name, resR7)
			}
		}

		// R8-P1-2 (Real PG): expected_outbound_intent_id CAS revokes ONLY the
		// exact armed intentId and rejects mismatched/cleared/ambiguous progress with ErrStaleCardState.
		intentTok1 := "pg_intent_r8_tok_1"
		intentOther := "pg_intent_r8_other"
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
					"inFlightIntent": map[string]any{
						"intentId": intentTok1, "stage": "chunk", "index": 0,
						"roomId": curRoom, "roomSeq": 1, "roomEpoch": curEpoch,
					},
				},
			},
		}); err != nil {
			t.Fatalf("PG seed outbound inFlightIntent: %v", err)
		}
		// R13-P1-5 (Real PG): arming a new inFlightIntent (or modifying outbound_progress)
		// without expected_outbound_intent_id while tok_1 is active MUST reject with
		// ErrStaleCardState (409) and keep tok_1 intact.
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
					"inFlightIntent": map[string]any{
						"intentId": "pg_intent_r13_delayed_tok3", "stage": "chunk", "index": 0,
						"roomId": curRoom, "roomSeq": 1, "roomEpoch": curEpoch,
					},
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG arming new intent over active tok_1 err = %v, want ErrStaleCardState", err)
		}
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": nil,
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG unguarded outbound_progress clear over active tok_1 err = %v, want ErrStaleCardState", err)
		}
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			ExpectedOutboundIntentID:  &intentOther,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG mismatched expected_outbound_intent_id err = %v, want ErrStaleCardState", err)
		}
		revokeRes, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			ExpectedOutboundIntentID:  &intentTok1,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		})
		if err != nil {
			t.Fatalf("PG matching expected_outbound_intent_id revoke failed: %v", err)
		}
		if !revokeRes.CardStateAuthoritative {
			t.Fatalf("PG ReportStatusWithResult expected CardStateAuthoritative=true")
		}
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			ExpectedOutboundIntentID:  &intentTok1,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG re-revoking cleared outbound_progress err = %v, want ErrStaleCardState", err)
		}

		// R14-P1-1 + R14-P1-2 (Real PG):
		// After revoke above, DB holds clean outbound_progress WITHOUT inFlightIntent
		// (roomSeq=1, sentChunks=0, outbound_room_seq=0). SQL three-valued logic MUST NOT
		// reject normal re-arming, 2nd chunk arming, 503 clear, or Telegram card commits!
		intentReArm429 := "pg_intent_r14_rearm_429"
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
					"inFlightIntent": map[string]any{
						"intentId": intentReArm429, "stage": "chunk", "index": 0,
						"roomId": curRoom, "roomSeq": 1, "roomEpoch": curEpoch,
					},
				},
			},
		}); err != nil {
			t.Fatalf("PG R14-P1-1 429 re-arm over clean outbound_progress failed: %v", err)
		}
		// Chunk 0 completes -> clean checkpoint (sentChunks=1, NO inFlightIntent).
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			ExpectedOutboundIntentID:  &intentReArm429,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 1,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); err != nil {
			t.Fatalf("PG R14-P1-1 chunk 0 clean checkpoint failed: %v", err)
		}
		// R14-P1-2 (Real PG): stale writer A attempting to re-arm already-completed chunk 0
		// (or regress sentChunks=0) MUST atomically 409!
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
					"inFlightIntent": map[string]any{
						"intentId": "pg_intent_r14_stale_chunk0", "stage": "chunk", "index": 0,
						"roomId": curRoom, "roomSeq": 1, "roomEpoch": curEpoch,
					},
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R14-P1-2 stale chunk 0 arm err = %v, want ErrStaleCardState", err)
		}
		// R14-P1-1 (Real PG): Discord 2nd chunk arming (index=1, sentChunks=1) over clean
		// outbound_progress MUST succeed!
		intentChunk1 := "pg_intent_r14_chunk1"
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 1,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
					"inFlightIntent": map[string]any{
						"intentId": intentChunk1, "stage": "chunk", "index": 1,
						"roomId": curRoom, "roomSeq": 1, "roomEpoch": curEpoch,
					},
				},
			},
		}); err != nil {
			t.Fatalf("PG R14-P1-1 2nd chunk arm over clean outbound_progress failed: %v", err)
		}
		// Active tok2 (intentChunk1) MUST still block unguarded arm/clear with 409.
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 1,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
					"inFlightIntent": map[string]any{
						"intentId": "pg_intent_r14_overlap_tok3", "stage": "chunk", "index": 1,
						"roomId": curRoom, "roomSeq": 1, "roomEpoch": curEpoch,
					},
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R14-P1-1 active tok2 mutual exclusion err = %v, want ErrStaleCardState", err)
		}
		// Chunk 1 finishes -> cardSent=true clean checkpoint (no inFlightIntent).
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			ExpectedOutboundIntentID:  &intentChunk1,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 2,
					"cardSent": true, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); err != nil {
			t.Fatalf("PG R14-P1-1 chunk 1 clean checkpoint failed: %v", err)
		}
		// R14-P1-2 (Real PG): cardSent=true MUST reject arming stage="card" with 409,
		// while allowing stage="html_attachment" index=0.
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 1, "sentChunks": 2,
					"cardSent": true, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
					"inFlightIntent": map[string]any{
						"intentId": "pg_intent_r14_dup_card", "stage": "card", "index": 0,
						"roomId": curRoom, "roomSeq": 1, "roomEpoch": curEpoch,
					},
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R14-P1-2 duplicate card arm when cardSent=true err = %v, want ErrStaleCardState", err)
		}
		// R14-P1-1 (Real PG): Telegram card commit + clean outbound_progress=null without
		// expected_outbound_intent_id MUST succeed over clean outbound_progress and advance watermark to 5.
		seq5 := int64(5)
		tgCard := map[string]any{
			"kind":       "approval",
			"decisionId": "dec_pg_r14_tg_card",
			"version":    1,
			"title":      "Telegram Card R14",
		}
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			OutboundRoomSeq:           &seq5,
			TouchOutbound:             true,
			PendingCard:               tgCard,
			AdapterStatePatch: map[string]any{
				"outbound_progress": nil,
			},
		}); err != nil {
			t.Fatalf("PG R14-P1-1 Telegram card commit + clean outbound_progress clear failed: %v", err)
		}
		// R14-P1-2 (Real PG): Once watermark is 5, arming candidate seq=5 (or seq=4) MUST atomically 409!
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 5, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
					"inFlightIntent": map[string]any{
						"intentId": "pg_intent_r14_covered_seq5", "stage": "chunk", "index": 0,
						"roomId": curRoom, "roomSeq": 5, "roomEpoch": curEpoch,
					},
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R14-P1-2 arming watermark-covered seq=5 err = %v, want ErrStaleCardState", err)
		}
		// Arming seq=6 (> watermark 5) succeeds, and 503 replay clean clear over clean progress succeeds.
		intentSeq6 := "pg_intent_r14_seq6"
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 6, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
					"inFlightIntent": map[string]any{
						"intentId": intentSeq6, "stage": "chunk", "index": 0,
						"roomId": curRoom, "roomSeq": 6, "roomEpoch": curEpoch,
					},
				},
			},
		}); err != nil {
			t.Fatalf("PG R14-P1-2 arming seq=6 above watermark 5 failed: %v", err)
		}
		// R15-P1-1 (Real PG): Chunk 0 of seq=6 finishes cleanly (sentChunks=1, NO inFlightIntent)
		// while watermark is still 5. A late closed seq=5 clear (outbound_room_seq=5,
		// outbound_progress=nil), an unguarded nil clear omitting outbound_room_seq, a stale
		// ordinary write for seq=5, and a regressive ordinary write (sentChunks=0) for seq=6
		// MUST ALL atomically return ErrStaleCardState (409) and leave seq=6 sentChunks=1 intact!
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			ExpectedOutboundIntentID:  &intentSeq6,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 6, "sentChunks": 1,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); err != nil {
			t.Fatalf("PG R15-P1-1 commit seq=6 sentChunks=1 clean checkpoint failed: %v", err)
		}
		closedDec5 := "dec_pg_r15_closed_seq5"
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:             &curRoom,
			ExpectedOutboundRoomID:     &curRoom,
			ExpectedOutboundRoomEpoch:  &curEpoch,
			OutboundRoomSeq:            &seq5,
			ClearPendingCard:           true,
			ClearPendingCardDecisionID: &closedDec5,
			AdapterStatePatch: map[string]any{
				"outbound_progress": nil,
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R15-P1-1 late closed seq=5 clear over seq=6 sentChunks=1 err = %v, want ErrStaleCardState", err)
		}
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": nil,
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R15-P1-1 nil clear without outbound_room_seq over seq=6 err = %v, want ErrStaleCardState", err)
		}
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 5, "sentChunks": 2,
					"cardSent": true, "cardPersisted": true, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R15-P1-1 stale ordinary seq=5 write over seq=6 err = %v, want ErrStaleCardState", err)
		}
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 6, "sentChunks": 0,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R15-P1-1 regressive ordinary seq=6 sentChunks=0 write err = %v, want ErrStaleCardState", err)
		}
		pgRowR15, err := queries.GetIMChannelBindingByID(ctx, pgCrossID)
		if err != nil {
			t.Fatalf("PG R15-P1-1 GetIMChannelBindingByID failed: %v", err)
		}
		var pgStateR15 map[string]any
		if err := json.Unmarshal(pgRowR15.AdapterStateJson, &pgStateR15); err != nil {
			t.Fatalf("PG R15-P1-1 unmarshal adapter_state_json failed: %v", err)
		}
		pgProgR15, _ := pgStateR15["outbound_progress"].(map[string]any)
		if pgProgR15 == nil || pgProgR15["roomSeq"] != float64(6) || pgProgR15["sentChunks"] != float64(1) {
			t.Fatalf("PG R15-P1-1 seq=6 sentChunks=1 was clobbered in PostgreSQL: %#v", pgStateR15["outbound_progress"])
		}
		// Monotonic ordinary update on seq=6 (cardSent=true) succeeds; regressive cardSent=false 409s!
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 6, "sentChunks": 1,
					"cardSent": true, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); err != nil {
			t.Fatalf("PG R15-P1-1 monotonic ordinary update cardSent=true failed: %v", err)
		}
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 6, "sentChunks": 1,
					"cardSent": false, "cardPersisted": false, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R15-P1-1 regressive ordinary cardSent=false over true err = %v, want ErrStaleCardState", err)
		}
		// Covering watermark commit for seq=6 clears outbound_progress cleanly, and subsequent
		// ordinary write for covered seq=6 MUST 409!
		seq6 := int64(6)
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			OutboundRoomSeq:           &seq6,
			TouchOutbound:             true,
			AdapterStatePatch: map[string]any{
				"outbound_progress": nil,
			},
		}); err != nil {
			t.Fatalf("PG R15-P1-1 covering seq=6 watermark clear failed: %v", err)
		}
		if _, err := svc3.ReportStatusWithResult(ctx, pgCrossID, imchannel.StatusUpdate{
			OutboundRoomID:            &curRoom,
			ExpectedOutboundRoomID:    &curRoom,
			ExpectedOutboundRoomEpoch: &curEpoch,
			AdapterStatePatch: map[string]any{
				"outbound_progress": map[string]any{
					"roomId": curRoom, "roomSeq": 6, "sentChunks": 1,
					"cardSent": true, "cardPersisted": true, "sentHtmlAttachments": 0, "sentDocuments": 0,
				},
			},
		}); !errors.Is(err, imchannel.ErrStaleCardState) {
			t.Fatalf("PG R15-P1-1 ordinary write for already-covered seq=6 err = %v, want ErrStaleCardState", err)
		}
	}

	// 4. Round-6 P1-1 (Real PG): node == nil on SetEnabled(false) and Disconnect preserves im_channel_pending_revokes and returns 503.
	svcNil := imchannel.New(queries, stubIMCollab{}, nil, box, nil, nil)
	if _, err := svcNil.SetEnabled(ctx, tenantID, accountID, humanActorID, "telegram", false); !errors.Is(err, imchannel.ErrRevokeSyncPending) {
		t.Fatalf("PG SetEnabled(false, node==nil) error = %v, want ErrRevokeSyncPending", err)
	}
	pendingNil, err := queries.ListIMChannelPendingRevokesForActor(ctx, store.ListIMChannelPendingRevokesForActorParams{
		TenantID: tenantID, HumanActorID: humanActorID, Provider: "telegram",
	})
	if err != nil || len(pendingNil) != 1 || pendingNil[0].BindingID != pgCrossID {
		t.Fatalf("PG SetEnabled(false, node==nil) must retain pending revoke [%s], got %+v (err=%v)", pgCrossID, pendingNil, err)
	}
	// Inject working revoker and retry SetEnabled(false) -> deletes row and succeeds.
	nodeRecoverDis := &stubIMNodeClient{}
	svcRecoverDis := imchannel.New(queries, stubIMCollab{}, nil, box, nodeRecoverDis, nil)
	if _, err := svcRecoverDis.SetEnabled(ctx, tenantID, accountID, humanActorID, "telegram", false); err != nil {
		t.Fatalf("PG SetEnabled(false, with revoker): %v", err)
	}
	pendingAfterDis, _ := queries.ListIMChannelPendingRevokesForActor(ctx, store.ListIMChannelPendingRevokesForActorParams{
		TenantID: tenantID, HumanActorID: humanActorID, Provider: "telegram",
	})
	if len(pendingAfterDis) != 0 {
		t.Fatalf("expected 0 pending revokes after confirmed SetEnabled(false), got %+v", pendingAfterDis)
	}

	// 5. Round-6 P1-2 / Round-7 #5 (Real PG): Concurrent ConfigureProvider calls under failing revoker
	// synchronize at a 2-party barrier inside BeginIMChannelTx (after pre-write drainPendingRevokes) so
	// BOTH deterministically execute PostgreSQL writes and BOTH replaced binding IDs land in im_channel_pending_revokes!
	var pgArrived atomic.Int32
	pgBarrierReady := make(chan struct{})
	bq := &barrierIMQueries{
		Queries: queries,
		beforeTx: func() {
			if pgArrived.Add(1) == 2 {
				close(pgBarrierReady)
			}
			select {
			case <-pgBarrierReady:
			case <-time.After(5 * time.Second):
			}
		},
	}
	nodeFailCfg := &stubIMNodeClient{revokeErr: errors.New("node unreachable during concurrent rebind")}
	svcFailCfg := imchannel.New(bq, stubIMCollab{}, nil, box, nodeFailCfg, nil)
	var wg sync.WaitGroup
	var resMu sync.Mutex
	var cfgIDs []string
	var cfgErrs []error
	for i := range 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			tok := "990011:AAH_pg_concurrent_token_AAAAAA"
			if idx == 1 {
				tok = "990011:AAH_pg_concurrent_token_BBBBBB"
			}
			res, cErr := svcFailCfg.ConfigureProvider(ctx, tenantID, accountID, humanActorID, "telegram", map[string]any{"bot_token": tok}, nil)
			resMu.Lock()
			if res.Binding.ID != "" {
				cfgIDs = append(cfgIDs, res.Binding.ID)
			}
			cfgErrs = append(cfgErrs, cErr)
			resMu.Unlock()
		}(i)
	}
	wg.Wait()
	if got := pgArrived.Load(); got != 2 {
		t.Fatalf("PG concurrent barrier arrivals = %d, want 2", got)
	}
	if got := bq.txBegan.Load(); got != 2 {
		t.Fatalf("PG concurrent BeginIMChannelTx count = %d, want 2", got)
	}
	if len(cfgIDs) != 2 || cfgIDs[0] == cfgIDs[1] || cfgIDs[0] == pgCrossID || cfgIDs[1] == pgCrossID {
		t.Fatalf("PG expected 2 distinct concurrent binding IDs (!= %s), got %v", pgCrossID, cfgIDs)
	}
	for i, cErr := range cfgErrs {
		if !errors.Is(cErr, imchannel.ErrRevokeSyncPending) {
			t.Fatalf("PG concurrent ConfigureProvider[%d] error = %v, want ErrRevokeSyncPending", i, cErr)
		}
	}
	finalBinding, err := queries.GetIMChannelBindingForActor(ctx, store.GetIMChannelBindingForActorParams{
		TenantID: tenantID, HumanActorID: humanActorID, Provider: "telegram",
	})
	if err != nil {
		t.Fatalf("GetIMChannelBindingForActor after concurrent rebind: %v", err)
	}
	durableRevokes, err := queries.ListIMChannelPendingRevokesForActor(ctx, store.ListIMChannelPendingRevokesForActorParams{
		TenantID: tenantID, HumanActorID: humanActorID, Provider: "telegram",
	})
	if err != nil {
		t.Fatalf("ListIMChannelPendingRevokesForActor after concurrent rebind: %v", err)
	}
	if len(durableRevokes) != 2 {
		t.Fatalf("PG expected exactly 2 durable pending revokes (pgCrossID + overwritten concurrent binding), got %d: %+v", len(durableRevokes), durableRevokes)
	}
	durableSet := map[string]bool{}
	for _, r := range durableRevokes {
		durableSet[r.BindingID] = true
	}
	if !durableSet[pgCrossID] {
		t.Fatalf("PG missing replaced initial binding %s in im_channel_pending_revokes: %+v", pgCrossID, durableRevokes)
	}
	pgOverwrittenCount := 0
	for _, id := range cfgIDs {
		if id != finalBinding.ID {
			pgOverwrittenCount++
			if !durableSet[id] {
				t.Fatalf("PG missing concurrent overwritten binding %s in im_channel_pending_revokes: %+v", id, durableRevokes)
			}
		}
	}
	if pgOverwrittenCount != 1 {
		t.Fatalf("PG expected 1 overwritten concurrent binding alongside finalBinding=%s in cfgIDs=%v", finalBinding.ID, cfgIDs)
	}
	// Disconnect with node == nil preserves finalBinding + prior pending revokes and returns 503.
	if err := svcNil.Disconnect(ctx, tenantID, humanActorID, "telegram"); !errors.Is(err, imchannel.ErrRevokeSyncPending) {
		t.Fatalf("PG Disconnect(node==nil) error = %v, want ErrRevokeSyncPending", err)
	}
	// Fresh Service instance with recovered revoker drains ALL persisted revokes in PG and deletes them.
	nodeFinal := &stubIMNodeClient{}
	svcFinal := imchannel.New(queries, stubIMCollab{}, nil, box, nodeFinal, nil)
	if err := svcFinal.Disconnect(ctx, tenantID, humanActorID, "telegram"); err != nil {
		t.Fatalf("PG final Disconnect drain: %v", err)
	}
	drainedSet := map[string]bool{}
	for _, id := range nodeFinal.calls() {
		drainedSet[id] = true
	}
	if !drainedSet[pgCrossID] || !drainedSet[finalBinding.ID] {
		t.Fatalf("PG final drain missed replaced bindings: got %v, want %s and %s", nodeFinal.calls(), pgCrossID, finalBinding.ID)
	}
	for _, id := range cfgIDs {
		if !drainedSet[id] {
			t.Fatalf("PG final drain missed concurrent binding %s: got %v", id, nodeFinal.calls())
		}
	}
	afterFinal, _ := queries.ListIMChannelPendingRevokesForActor(ctx, store.ListIMChannelPendingRevokesForActorParams{
		TenantID: tenantID, HumanActorID: humanActorID, Provider: "telegram",
	})
	if len(afterFinal) != 0 {
		t.Fatalf("expected 0 pending revokes after final PG drain, got %+v", afterFinal)
	}
}
