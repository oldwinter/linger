package integration_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type stubIMNodeClient struct {
	mu          sync.Mutex
	revokeErr   error
	revokeCalls []string
}

func (n *stubIMNodeClient) Reconcile(context.Context) (int, error) { return 0, nil }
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
func (n *stubIMNodeClient) StartPairing(context.Context, string) (imchannel.NodePairingResult, error) {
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
	// real migration 01008 tables, CTE transactions, and JSONB CAS clauses.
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
}
