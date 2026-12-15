package imchannel

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestDisconnectAndSetEnabledFalseWithNilNodePreservePendingRevokeAndReturn503(t *testing.T) {
	box := testSecretBox(t)

	// Subcase A: Disconnect with node == nil preserves im_channel_pending_revokes and returns ErrRevokeSyncPending (503).
	fsDisc := newFakeStore()
	fsDisc.bindings["imc_nil_disc"] = store.ImChannelBinding{
		ID:           "imc_nil_disc",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "telegram",
		Enabled:      true,
		ConfigJson:   []byte(`{"bot_id":"123","remote_user_id":"777"}`),
	}
	svcNilDisc := New(fsDisc, &fakeCollab{}, &fakeDecisions{}, box, nil, nil)
	if err := svcNilDisc.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("Disconnect(node==nil) error = %v, want ErrRevokeSyncPending", err)
	}
	pending, _ := fsDisc.ListIMChannelPendingRevokesForActor(context.Background(), store.ListIMChannelPendingRevokesForActorParams{
		TenantID: "ten_1", HumanActorID: "act_1", Provider: "telegram",
	})
	if len(pending) != 1 || pending[0].BindingID != "imc_nil_disc" {
		t.Fatalf("Disconnect(node==nil) must preserve pending revoke row, got %+v", pending)
	}
	// Retry while node is still nil MUST still return ErrRevokeSyncPending and keep the row.
	if err := svcNilDisc.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("Disconnect retry(node==nil) error = %v, want ErrRevokeSyncPending", err)
	}
	pending, _ = fsDisc.ListIMChannelPendingRevokesForActor(context.Background(), store.ListIMChannelPendingRevokesForActorParams{
		TenantID: "ten_1", HumanActorID: "act_1", Provider: "telegram",
	})
	if len(pending) != 1 {
		t.Fatalf("Disconnect retry(node==nil) deleted pending revoke row prematurely: %+v", pending)
	}
	// Inject revoker and retry -> confirms revoke, deletes row, returns nil.
	fnDisc := &fakeNode{}
	svcWithNodeDisc := New(fsDisc, &fakeCollab{}, &fakeDecisions{}, box, fnDisc, nil)
	if err := svcWithNodeDisc.Disconnect(context.Background(), "ten_1", "act_1", "telegram"); err != nil {
		t.Fatalf("Disconnect(with revoker) error = %v, want nil", err)
	}
	fnDisc.mu.Lock()
	discCalls := append([]fakeRevokeCall(nil), fnDisc.revokes...)
	fnDisc.mu.Unlock()
	if len(discCalls) != 1 || discCalls[0].BindingID != "imc_nil_disc" {
		t.Fatalf("Disconnect(with revoker) revokes = %+v, want [imc_nil_disc]", discCalls)
	}
	pending, _ = fsDisc.ListIMChannelPendingRevokesForActor(context.Background(), store.ListIMChannelPendingRevokesForActorParams{
		TenantID: "ten_1", HumanActorID: "act_1", Provider: "telegram",
	})
	if len(pending) != 0 {
		t.Fatalf("expected pending revokes empty after confirmed Disconnect, got %+v", pending)
	}

	// Subcase B: SetEnabled(false) with node == nil preserves im_channel_pending_revokes and returns ErrRevokeSyncPending (503).
	fsDis := newFakeStore()
	fsDis.bindings["imc_nil_disable"] = store.ImChannelBinding{
		ID:           "imc_nil_disable",
		TenantID:     "ten_1",
		AccountID:    "acc_1",
		HumanActorID: "act_1",
		Provider:     "telegram",
		Enabled:      true,
		ConfigJson:   []byte(`{"bot_id":"123","remote_user_id":"777"}`),
	}
	svcNilDis := New(fsDis, &fakeCollab{}, &fakeDecisions{}, box, nil, nil)
	if _, err := svcNilDis.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("SetEnabled(false, node==nil) error = %v, want ErrRevokeSyncPending", err)
	}
	pendingDis, _ := fsDis.ListIMChannelPendingRevokesForActor(context.Background(), store.ListIMChannelPendingRevokesForActorParams{
		TenantID: "ten_1", HumanActorID: "act_1", Provider: "telegram",
	})
	if len(pendingDis) != 1 || pendingDis[0].BindingID != "imc_nil_disable" {
		t.Fatalf("SetEnabled(false, node==nil) must preserve pending revoke row, got %+v", pendingDis)
	}
	// Retry SetEnabled(false) while node is still nil MUST still return 503 and preserve row.
	if _, err := svcNilDis.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false); !errors.Is(err, ErrRevokeSyncPending) {
		t.Fatalf("SetEnabled(false) retry(node==nil) error = %v, want ErrRevokeSyncPending", err)
	}
	// Inject revoker and retry SetEnabled(false) -> deletes row and returns nil (200).
	fnDis := &fakeNode{}
	svcWithNodeDis := New(fsDis, &fakeCollab{}, &fakeDecisions{}, box, fnDis, nil)
	if _, err := svcWithNodeDis.SetEnabled(context.Background(), "ten_1", "acc_1", "act_1", "telegram", false); err != nil {
		t.Fatalf("SetEnabled(false, with revoker) error = %v, want nil", err)
	}
	fnDis.mu.Lock()
	disCalls := append([]fakeRevokeCall(nil), fnDis.revokes...)
	fnDis.mu.Unlock()
	if len(disCalls) != 1 || disCalls[0].BindingID != "imc_nil_disable" {
		t.Fatalf("SetEnabled(false, with revoker) revokes = %+v, want [imc_nil_disable]", disCalls)
	}
	pendingDis, _ = fsDis.ListIMChannelPendingRevokesForActor(context.Background(), store.ListIMChannelPendingRevokesForActorParams{
		TenantID: "ten_1", HumanActorID: "act_1", Provider: "telegram",
	})
	if len(pendingDis) != 0 {
		t.Fatalf("expected pending revokes empty after confirmed SetEnabled(false), got %+v", pendingDis)
	}
}

func TestConcurrentReconfigureAndRotationAtomicallyRecordReplacedBindingIDs(t *testing.T) {
	fs := newFakeStore()
	box := testSecretBox(t)

	// Start with an initial configured binding B0.
	fnOK := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "444001", BotUsername: "rebind_bot"},
	}
	svc0 := New(fs, &fakeCollab{latest: 1}, &fakeDecisions{}, box, fnOK, nil)
	cfg0, err := svc0.ConfigureProvider(
		context.Background(),
		"ten_1", "acc_1", "act_1", "telegram",
		map[string]any{"bot_token": "444001:AAH_rebind_secret_token_ABCDEFGHI"},
		nil,
	)
	if err != nil {
		t.Fatalf("initial ConfigureProvider: %v", err)
	}
	b0ID := cfg0.Binding.ID

	// Two concurrent ConfigureProvider calls race while Node revoker is failing (503).
	// Synchronize both goroutines right before DB write (after pre-write drainPendingRevokes)
	// so BOTH deterministically execute UpsertConfiguredIMChannelBinding instead of one
	// short-circuiting, proving B0 AND the overwritten concurrent binding are BOTH recorded.
	var arrived atomic.Int32
	barrierReady := make(chan struct{})
	fs.upsertCount.Store(0)
	fs.beforeUpsert = func() {
		if arrived.Add(1) == 2 {
			close(barrierReady)
		}
		select {
		case <-barrierReady:
		case <-time.After(5 * time.Second):
		}
	}
	defer func() { fs.beforeUpsert = nil }()

	fnDown := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "444001", BotUsername: "rebind_bot"},
		revokeErr:  errors.New("node unreachable"),
	}
	svcDown := New(fs, &fakeCollab{latest: 2}, &fakeDecisions{}, box, fnDown, nil)
	var wg sync.WaitGroup
	var mu sync.Mutex
	var createdIDs []string
	var errs []error
	for i := range 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			token := "444001:AAH_rebind_secret_token_ABCDEFGHI"
			if idx == 1 {
				token = "444001:AAH_rebind_secret_token_JKLMNOPQR"
			}
			res, cfgErr := svcDown.ConfigureProvider(
				context.Background(),
				"ten_1", "acc_1", "act_1", "telegram",
				map[string]any{"bot_token": token},
				nil,
			)
			mu.Lock()
			if res.Binding.ID != "" {
				createdIDs = append(createdIDs, res.Binding.ID)
			}
			errs = append(errs, cfgErr)
			mu.Unlock()
		}(i)
	}
	wg.Wait()
	if got := arrived.Load(); got != 2 {
		t.Fatalf("concurrent barrier arrivals = %d, want 2 (one goroutine short-circuited before DB write)", got)
	}
	if got := fs.upsertCount.Load(); got != 2 {
		t.Fatalf("UpsertConfiguredIMChannelBinding call count = %d, want 2", got)
	}
	if len(createdIDs) != 2 || createdIDs[0] == createdIDs[1] || createdIDs[0] == b0ID || createdIDs[1] == b0ID {
		t.Fatalf("expected 2 distinct newly created binding IDs ( != %s ), got %v", b0ID, createdIDs)
	}
	for i, e := range errs {
		if !errors.Is(e, ErrRevokeSyncPending) {
			t.Fatalf("concurrent ConfigureProvider[%d] error = %v, want ErrRevokeSyncPending", i, e)
		}
	}

	// Simulate restart with a fresh Service instance (empty in-memory state).
	// Check durable im_channel_pending_revokes: every replaced binding ID MUST be present.
	currentRow, err := fs.GetIMChannelBindingForActor(context.Background(), store.GetIMChannelBindingForActorParams{
		TenantID: "ten_1", HumanActorID: "act_1", Provider: "telegram",
	})
	if err != nil {
		t.Fatalf("GetIMChannelBindingForActor: %v", err)
	}
	pendingRows, err := fs.ListIMChannelPendingRevokesForActor(context.Background(), store.ListIMChannelPendingRevokesForActorParams{
		TenantID: "ten_1", HumanActorID: "act_1", Provider: "telegram",
	})
	if err != nil {
		t.Fatalf("ListIMChannelPendingRevokesForActor: %v", err)
	}
	if len(pendingRows) != 2 {
		t.Fatalf("expected exactly 2 durable pending revokes (B0 + overwritten concurrent binding), got %d: %+v", len(pendingRows), pendingRows)
	}
	pendingSet := map[string]bool{}
	for _, r := range pendingRows {
		pendingSet[r.BindingID] = true
	}
	if !pendingSet[b0ID] {
		t.Fatalf("initial binding %s missing from durable im_channel_pending_revokes: %+v", b0ID, pendingRows)
	}
	overwrittenCount := 0
	for _, id := range createdIDs {
		if id != currentRow.ID {
			overwrittenCount++
			if !pendingSet[id] {
				t.Fatalf("overwritten concurrent binding %s missing from durable im_channel_pending_revokes: %+v", id, pendingRows)
			}
		}
	}
	if overwrittenCount != 1 {
		t.Fatalf("expected 1 overwritten concurrent binding alongside currentRow=%s in createdIDs=%v", currentRow.ID, createdIDs)
	}

	// Restarted Service with recovered revoker drains all replaced binding IDs cleanly on RefreshPairingCode.
	fnRecovered := &fakeNode{
		testResult: NodeTestResult{OK: true, BotID: "444001", BotUsername: "rebind_bot"},
	}
	svcRestarted := New(fs, &fakeCollab{latest: 3}, &fakeDecisions{}, box, fnRecovered, nil)
	refreshed, err := svcRestarted.RefreshPairingCode(context.Background(), "ten_1", "acc_1", "act_1", "telegram")
	if err != nil {
		t.Fatalf("restarted RefreshPairingCode: %v", err)
	}
	fnRecovered.mu.Lock()
	recoveredCalls := append([]fakeRevokeCall(nil), fnRecovered.revokes...)
	fnRecovered.mu.Unlock()
	revokedSet := map[string]bool{}
	for _, call := range recoveredCalls {
		revokedSet[call.BindingID] = true
	}
	if !revokedSet[b0ID] || !revokedSet[currentRow.ID] {
		t.Fatalf("expected restarted service to revoke B0 (%s) and previous active (%s), got %+v", b0ID, currentRow.ID, recoveredCalls)
	}
	for _, id := range createdIDs {
		if id != refreshed.Binding.ID && !revokedSet[id] {
			t.Fatalf("expected restarted service to revoke overwritten binding %s, got %+v", id, recoveredCalls)
		}
	}
	remaining, _ := fs.ListIMChannelPendingRevokesForActor(context.Background(), store.ListIMChannelPendingRevokesForActorParams{
		TenantID: "ten_1", HumanActorID: "act_1", Provider: "telegram",
	})
	if len(remaining) != 0 {
		t.Fatalf("expected 0 pending revokes after restarted drain, got %+v", remaining)
	}
}

func TestCrossRoomSwitchRequiresExpectedRoomCASAndRejectsLateOldRoomWrite(t *testing.T) {
	fs := newFakeStore()
	box := testSecretBox(t)
	svc := New(fs, &fakeCollab{latest: 0}, &fakeDecisions{}, box, &fakeNode{}, nil)

	bindingID := "imc_cas_cross_room"
	roomR1 := "room_r1"
	roomR2 := "room_r2"
	fs.bindings[bindingID] = store.ImChannelBinding{
		ID:                bindingID,
		TenantID:          "ten_1",
		AccountID:         "acc_1",
		HumanActorID:      "act_1",
		Provider:          "telegram",
		Enabled:           true,
		ConfigJson:        []byte(`{"bot_id":"123","remote_user_id":"777"}`),
		AdapterStateJson:  []byte(`{"chat_id":"777","active_card_ref":{"decisionId":"dec_r1","stepIndex":0,"messageId":101}}`),
		OutboundRoomID:    pgtype.Text{String: roomR1, Valid: true},
		OutboundRoomSeq:   1,
		OutboundRoomEpoch: 0,
		PendingCardJson:   []byte(`{"kind":"question","decisionId":"dec_r1","version":1,"currentIndex":0}`),
	}

	// 1. Unproven cross-room write to R2 (omitting ExpectedOutboundRoomID OR omitting ExpectedOutboundRoomEpoch) MUST fail with 409 ErrStaleCardState.
	seq0 := int64(0)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:   &roomR2,
		OutboundRoomSeq:  &seq0,
		ClearPendingCard: true,
	}); !errors.Is(err, ErrStaleCardState) || !errors.Is(err, ErrConflict) {
		t.Fatalf("unproven switch to R2 error = %v, want ErrStaleCardState / ErrConflict", err)
	}
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		ExpectedOutboundRoomID: &roomR1,
		OutboundRoomID:         &roomR2,
		OutboundRoomSeq:        &seq0,
		ClearPendingCard:       true,
	}); !errors.Is(err, ErrStaleCardState) || !errors.Is(err, ErrConflict) {
		t.Fatalf("room-only switch without ExpectedOutboundRoomEpoch error = %v, want ErrStaleCardState / ErrConflict", err)
	}

	// 2. Proven switch R1 -> R2 with ExpectedOutboundRoomID="room_r1" and ExpectedOutboundRoomEpoch=0 succeeds.
	epoch0 := int64(0)
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		ExpectedOutboundRoomID:    &roomR1,
		ExpectedOutboundRoomEpoch: &epoch0,
		OutboundRoomID:            &roomR2,
		OutboundRoomSeq:           &seq0,
		ClearPendingCard:          true,
		AdapterStatePatch:         map[string]any{"active_card_ref": nil},
	}); err != nil {
		t.Fatalf("proven switch R1->R2 failed: %v", err)
	}

	// 3. Advance R2 to Q2 (currentIndex=1, stepIndex=1, messageId=202).
	epoch1 := int64(1)
	seq1 := int64(1)
	r2Q2Card := map[string]any{
		"kind":             "question",
		"decisionId":       "dec_r2_wizard",
		"version":          1,
		"currentIndex":     1,
		"cardStateVersion": 2,
	}
	r2Q2Ref := map[string]any{
		"decisionId":       "dec_r2_wizard",
		"kind":             "question",
		"version":          1,
		"stepIndex":        1,
		"cardStateVersion": 2,
		"messageId":        202,
	}
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		OutboundRoomID:            &roomR2,
		OutboundRoomSeq:           &seq1,
		ExpectedOutboundRoomEpoch: &epoch1,
		PendingCard:               r2Q2Card,
		AdapterStatePatch:         map[string]any{"active_card_ref": r2Q2Ref},
		TouchInbound:              true,
	}); err != nil {
		t.Fatalf("commit R2 Q2 failed: %v", err)
	}

	// 4. Delayed R1 Q1 write-back arrives (without ExpectedOutboundRoomID, with stale ExpectedOutboundRoomID, or with stale epoch0).
	// ALL MUST return 409 ErrStaleCardState without touching R2's Q2 or active_card_ref!
	r1Q1Card := map[string]any{
		"kind":             "question",
		"decisionId":       "dec_r1",
		"version":          1,
		"currentIndex":     0,
		"cardStateVersion": 1,
	}
	r1Q1Ref := map[string]any{
		"decisionId":       "dec_r1",
		"kind":             "question",
		"version":          1,
		"stepIndex":        0,
		"cardStateVersion": 1,
		"messageId":        101,
	}
	for _, tc := range []struct {
		name   string
		update StatusUpdate
	}{
		{
			name: "late R1 Q1 without expected room",
			update: StatusUpdate{
				OutboundRoomID:    &roomR1,
				OutboundRoomSeq:   &seq1,
				PendingCard:       r1Q1Card,
				AdapterStatePatch: map[string]any{"active_card_ref": r1Q1Ref},
			},
		},
		{
			name: "late R1 Q1 with stale expected epoch",
			update: StatusUpdate{
				ExpectedOutboundRoomEpoch: &epoch0,
				PendingCard:               r1Q1Card,
				AdapterStatePatch:         map[string]any{"active_card_ref": r1Q1Ref},
			},
		},
		{
			name: "stale duplicate R1->R2 switch trying to clear R2 Q2",
			update: StatusUpdate{
				ExpectedOutboundRoomID:    &roomR1,
				ExpectedOutboundRoomEpoch: &epoch0,
				OutboundRoomID:            &roomR2,
				OutboundRoomSeq:           &seq0,
				ClearPendingCard:          true,
				AdapterStatePatch:         map[string]any{"active_card_ref": nil},
			},
		},
	} {
		err := svc.ReportStatus(context.Background(), bindingID, tc.update)
		if !errors.Is(err, ErrStaleCardState) || !errors.Is(err, ErrConflict) {
			t.Fatalf("%s: error = %v, want ErrStaleCardState / ErrConflict", tc.name, err)
		}
	}

	// Verify R2's Q2 and active_card_ref are completely intact.
	row, err := fs.GetIMChannelBindingByID(context.Background(), bindingID)
	if err != nil {
		t.Fatalf("GetIMChannelBindingByID: %v", err)
	}
	if row.OutboundRoomID.String != roomR2 || row.OutboundRoomEpoch != 1 {
		t.Fatalf("room=%q epoch=%d, want room=%q epoch=1", row.OutboundRoomID.String, row.OutboundRoomEpoch, roomR2)
	}
	persistedCard := decodeObjectJSON(row.PendingCardJson)
	if stringField(persistedCard, "decisionId") != "dec_r2_wizard" {
		t.Fatalf("persisted pending_card overwritten: %+v", persistedCard)
	}
	if gotIdx, ok := parseJSONNonNegInt(persistedCard, "currentIndex"); !ok || gotIdx != 1 {
		t.Fatalf("persisted pending_card currentIndex = %v, want 1", gotIdx)
	}
	persistedState := decodeObjectJSON(row.AdapterStateJson)
	persistedRef, _ := persistedState["active_card_ref"].(map[string]any)
	if stringField(persistedRef, "decisionId") != "dec_r2_wizard" {
		t.Fatalf("persisted active_card_ref overwritten: %+v", persistedRef)
	}
	if gotMsg, ok := parseJSONNonNegInt(persistedRef, "messageId"); !ok || gotMsg != 202 {
		t.Fatalf("persisted active_card_ref messageId = %v, want 202", gotMsg)
	}

	// 5. Round-7 P1-1 ABA closure: switch R2 (epoch 1) -> R1 (epoch 2), then reject late R1 -> R2
	// requests supplying ExpectedOutboundRoomID="room_r1" alone (no epoch) OR stale epoch=0!
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		ExpectedOutboundRoomID:    &roomR2,
		ExpectedOutboundRoomEpoch: &epoch1,
		OutboundRoomID:            &roomR1,
		OutboundRoomSeq:           &seq0,
		ClearPendingCard:          true,
		AdapterStatePatch:         map[string]any{"active_card_ref": nil},
	}); err != nil {
		t.Fatalf("proven switch R2->R1 failed: %v", err)
	}
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		ExpectedOutboundRoomID: &roomR1,
		OutboundRoomID:         &roomR2,
		OutboundRoomSeq:        &seq0,
		ClearPendingCard:       true,
	}); !errors.Is(err, ErrStaleCardState) || !errors.Is(err, ErrConflict) {
		t.Fatalf("ABA R1->R2 omitting epoch error = %v, want ErrStaleCardState / ErrConflict", err)
	}
	if err := svc.ReportStatus(context.Background(), bindingID, StatusUpdate{
		ExpectedOutboundRoomID:    &roomR1,
		ExpectedOutboundRoomEpoch: &epoch0,
		OutboundRoomID:            &roomR2,
		OutboundRoomSeq:           &seq0,
		ClearPendingCard:          true,
	}); !errors.Is(err, ErrStaleCardState) || !errors.Is(err, ErrConflict) {
		t.Fatalf("ABA R1->R2 with stale epoch=0 error = %v, want ErrStaleCardState / ErrConflict", err)
	}
	abaRow, err := fs.GetIMChannelBindingByID(context.Background(), bindingID)
	if err != nil {
		t.Fatalf("GetIMChannelBindingByID after ABA: %v", err)
	}
	if abaRow.OutboundRoomID.String != roomR1 || abaRow.OutboundRoomEpoch != 2 {
		t.Fatalf("after ABA rejections room=%q epoch=%d, want room=%q epoch=2", abaRow.OutboundRoomID.String, abaRow.OutboundRoomEpoch, roomR1)
	}

	// 6. Initial room assignment NULL -> room_init also enforces dual-field CAS (expected_room="" AND expected_epoch=0).
	initID := "imc_cas_init_room"
	emptyRoom := ""
	fs.bindings[initID] = store.ImChannelBinding{
		ID:                initID,
		TenantID:          "ten_1",
		AccountID:         "acc_1",
		HumanActorID:      "act_1",
		Provider:          "telegram",
		Enabled:           true,
		ConfigJson:        []byte(`{"bot_id":"123","remote_user_id":"777"}`),
		AdapterStateJson:  []byte(`{}`),
		OutboundRoomEpoch: 0,
	}
	if err := svc.ReportStatus(context.Background(), initID, StatusUpdate{
		ExpectedOutboundRoomID: &emptyRoom,
		OutboundRoomID:         &roomR1,
		OutboundRoomSeq:        &seq0,
	}); !errors.Is(err, ErrStaleCardState) {
		t.Fatalf("initial room assignment omitting epoch error = %v, want ErrStaleCardState", err)
	}
	if err := svc.ReportStatus(context.Background(), initID, StatusUpdate{
		ExpectedOutboundRoomID:    &emptyRoom,
		ExpectedOutboundRoomEpoch: &epoch0,
		OutboundRoomID:            &roomR1,
		OutboundRoomSeq:           &seq0,
	}); err != nil {
		t.Fatalf("initial room assignment with dual-field CAS failed: %v", err)
	}
	initRow, _ := fs.GetIMChannelBindingByID(context.Background(), initID)
	if initRow.OutboundRoomID.String != roomR1 || initRow.OutboundRoomEpoch != 1 {
		t.Fatalf("initRow room=%q epoch=%d, want room=%q epoch=1", initRow.OutboundRoomID.String, initRow.OutboundRoomEpoch, roomR1)
	}
}
