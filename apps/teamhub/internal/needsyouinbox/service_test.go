package needsyouinbox

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

func TestEvaluateSnoozeAndHelpers(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

	if until, snoozed := evaluateSnooze(pgtype.Timestamptz{}, now); snoozed || until != nil {
		t.Fatalf("empty timestamptz = (%v, %v), want (nil, false)", until, snoozed)
	}
	past := pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true}
	if until, snoozed := evaluateSnooze(past, now); snoozed || until != nil {
		t.Fatalf("expired snooze = (%v, %v), want (nil, false)", until, snoozed)
	}
	future := pgtype.Timestamptz{Time: now.Add(time.Hour), Valid: true}
	until, snoozed := evaluateSnooze(future, now)
	if !snoozed || until == nil || !until.Equal(future.Time) {
		t.Fatalf("active snooze = (%v, %v), want (%v, true)", until, snoozed, future.Time)
	}

	if got := resolveRoomDisplayName("direct", "Direct Room", "  Codex Agent "); got != "Codex Agent" {
		t.Fatalf("resolveRoomDisplayName(direct) = %q, want Codex Agent", got)
	}
	if got := resolveRoomDisplayName("room", "  Release Room ", "Ignored"); got != "Release Room" {
		t.Fatalf("resolveRoomDisplayName(room) = %q, want Release Room", got)
	}
	if got := resolveRoomDisplayName("room", "   ", ""); got != "Room" {
		t.Fatalf("resolveRoomDisplayName(empty) = %q, want Room", got)
	}

	if !computerOnline("online", pgtype.Timestamptz{Time: now.Add(-30 * time.Second), Valid: true}, now) {
		t.Fatalf("expected recently seen online computer to be online")
	}
	if computerOnline("online", pgtype.Timestamptz{Time: now.Add(-2 * time.Minute), Valid: true}, now) {
		t.Fatalf("expected stale online computer to be offline")
	}
	if computerOnline("offline", pgtype.Timestamptz{Time: now, Valid: true}, now) {
		t.Fatalf("expected offline status computer to be offline")
	}
}

func TestServiceValidationWithoutPool(t *testing.T) {
	t.Parallel()

	svc := &Service{now: func() time.Time { return time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC) }}
	if _, err := svc.GetInbox(context.Background(), "acc_1", "ten_1", false, 50); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("GetInbox(nil pool) err = %v, want ErrUnavailable", err)
	}
	if _, err := svc.Snooze(context.Background(), "acc_1", "ten_1", ItemKindDecision, "dec_1", time.Now().Add(time.Hour)); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Snooze(nil pool) err = %v, want ErrUnavailable", err)
	}
	if _, err := svc.Unsnooze(context.Background(), "acc_1", "ten_1", ItemKindDecision, "dec_1"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("Unsnooze(nil pool) err = %v, want ErrUnavailable", err)
	}
}

func TestParseHerdrTerminalItemID(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		raw      string
		wantComp string
		wantAddr string
		wantOK   bool
	}{
		{"comp_1/t1", "comp_1", "t1", true},
		{"comp_1/vps/t7", "comp_1", "vps/t7", true},
		{"", "", "", false},
		{"comp_1", "", "", false},
		{"/t1", "", "", false},
		{"comp_1/", "", "", false},
		{" comp_1/t1", "", "", false},
		{"comp_1/t1 ", "", "", false},
	} {
		comp, addr, ok := parseHerdrTerminalItemID(tc.raw)
		if ok != tc.wantOK || comp != tc.wantComp || addr != tc.wantAddr {
			t.Errorf("parseHerdrTerminalItemID(%q) = (%q, %q, %v), want (%q, %q, %v)",
				tc.raw, comp, addr, ok, tc.wantComp, tc.wantAddr, tc.wantOK)
		}
	}
}

func TestGetInboxSingleflightCoalescesIsolatesAndDetachesCancel(t *testing.T) {
	t.Parallel()

	entered := make(chan struct{})
	release := make(chan struct{})
	allPeersJoined := make(chan struct{})
	var enteredOnce, joinedOnce sync.Once
	var mu sync.Mutex
	callsByKey := map[string]int{}

	const peers = 6
	svc := &Service{
		now: func() time.Time { return time.Date(2026, 12, 27, 0, 0, 0, 0, time.UTC) },
		loadFn: func(ctx context.Context, accountID, tenantID string, includeSnoozed bool, limit int32) (Inbox, error) {
			key := fmt.Sprintf("%s|%s|%t|%d", tenantID, accountID, includeSnoozed, limit)
			mu.Lock()
			callsByKey[key]++
			mu.Unlock()
			if key == "ten_1|acc_1|false|100" {
				enteredOnce.Do(func() { close(entered) })
				<-release
				if ctx.Err() != nil {
					t.Errorf("detached singleflight context canceled: %v", ctx.Err())
				}
			}
			roomName := "Room " + accountID
			dueText := "tomorrow"
			return Inbox{
				GeneratedAt: time.Date(2026, 12, 27, 0, 0, 0, 0, time.UTC),
				Counts:      Counts{NeedsYou: 1},
				Decisions: []DecisionItem{{
					DecisionID: "dec_" + accountID,
					CardJSON:   json.RawMessage(`{"kind":"question"}`),
				}},
				WaitingWorkItems: []WorkItemEntry{{
					WorkItem:           workitem.Item{ID: "wi_" + accountID, OriginRoomName: &roomName},
					OriginRoomName:     &roomName,
					PendingDecisionIDs: []string{"dec_" + accountID},
				}},
				DueTrackingItems: []TrackingItemEntry{{
					ID:      "ti_" + accountID,
					DueText: &dueText,
				}},
			}, nil
		},
	}
	svc.inboxFlight.SetOnJoinHook(func(key string, waiters int) {
		if key == "ten_1\x00acc_1\x00false\x00100" && waiters == 1+peers {
			joinedOnce.Do(func() { close(allPeersJoined) })
		}
	})

	firstCtx, cancelFirst := context.WithCancel(t.Context())
	defer cancelFirst()

	firstErr := make(chan error, 1)
	go func() {
		_, err := svc.GetInbox(firstCtx, "acc_1", "ten_1", false, 0)
		firstErr <- err
	}()
	<-entered

	// Coalesced peers share the in-flight request for (ten_1, acc_1, false, 100).
	var wg sync.WaitGroup
	peerErrs := make(chan error, peers)
	for range peers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, err := svc.GetInbox(t.Context(), "acc_1", "ten_1", false, 100)
			if err != nil {
				peerErrs <- err
				return
			}
			if len(got.Decisions) != 1 || got.Decisions[0].DecisionID != "dec_acc_1" {
				peerErrs <- fmt.Errorf("unexpected decisions: %+v", got.Decisions)
				return
			}
			// Mutate returned slices/bytes/pointers to verify defensive copy isolation under -race.
			got.Decisions[0].CardJSON[0] = 'X'
			got.WaitingWorkItems[0].PendingDecisionIDs[0] = "mutated"
			*got.WaitingWorkItems[0].OriginRoomName = "mutated"
			*got.DueTrackingItems[0].DueText = "mutated"
		}()
	}

	// Deterministically confirm all peers joined before canceling or releasing.
	<-allPeersJoined

	// Distinct account, tenant, includeSnoozed, or limit MUST NOT coalesce or leak.
	for _, tc := range []struct {
		account string
		tenant  string
		snoozed bool
		limit   int32
	}{
		{"acc_2", "ten_1", false, 100},
		{"acc_1", "ten_2", false, 100},
		{"acc_1", "ten_1", true, 100},
		{"acc_1", "ten_1", false, 20},
	} {
		got, err := svc.GetInbox(t.Context(), tc.account, tc.tenant, tc.snoozed, tc.limit)
		if err != nil {
			t.Fatalf("isolated call (%+v) failed: %v", tc, err)
		}
		if len(got.Decisions) != 1 || got.Decisions[0].DecisionID != "dec_"+tc.account {
			t.Fatalf("isolated call (%+v) got wrong account data: %+v", tc, got.Decisions)
		}
	}

	cancelFirst()
	if err := <-firstErr; !errors.Is(err, context.Canceled) {
		t.Fatalf("first caller err = %v, want context.Canceled", err)
	}

	close(release)
	wg.Wait()
	close(peerErrs)
	for err := range peerErrs {
		t.Fatal(err)
	}

	mu.Lock()
	coalescedCalls := callsByKey["ten_1|acc_1|false|100"]
	mu.Unlock()
	if coalescedCalls != 1 {
		t.Fatalf("expected 1 coalesced load call for primary key, got %d", coalescedCalls)
	}

	// Subsequent call after completion must fetch fresh state (no TTL cache).
	if _, err := svc.GetInbox(t.Context(), "acc_1", "ten_1", false, 100); err != nil {
		t.Fatalf("post-flight refresh failed: %v", err)
	}
	mu.Lock()
	afterSeqCalls := callsByKey["ten_1|acc_1|false|100"]
	mu.Unlock()
	if afterSeqCalls != 2 {
		t.Fatalf("expected 2 total calls after sequential refresh, got %d", afterSeqCalls)
	}
}

func TestGetInboxSingleflightCancelsBackendWhenAllWaitersCancel(t *testing.T) {
	t.Parallel()

	entered := make(chan struct{})
	secondJoined := make(chan struct{})
	backendCanceled := make(chan struct{})
	var enteredOnce, joinedOnce, cancelOnce sync.Once
	var mu sync.Mutex
	calls := 0

	svc := &Service{
		now: func() time.Time { return time.Date(2026, 12, 27, 0, 0, 0, 0, time.UTC) },
		loadFn: func(ctx context.Context, accountID, _ string, _ bool, _ int32) (Inbox, error) {
			mu.Lock()
			calls++
			callNum := calls
			mu.Unlock()
			if callNum == 1 {
				enteredOnce.Do(func() { close(entered) })
				<-ctx.Done()
				cancelOnce.Do(func() { close(backendCanceled) })
				return Inbox{}, ctx.Err()
			}
			return Inbox{
				Counts: Counts{NeedsYou: 1},
				Decisions: []DecisionItem{{
					DecisionID: "dec_" + accountID,
				}},
			}, nil
		},
	}
	svc.inboxFlight.SetOnJoinHook(func(key string, waiters int) {
		if key == "ten_1\x00acc_1\x00false\x00100" && waiters == 2 {
			joinedOnce.Do(func() { close(secondJoined) })
		}
	})

	ctx1, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel2()

	err1 := make(chan error, 1)
	err2 := make(chan error, 1)
	go func() {
		_, err := svc.GetInbox(ctx1, "acc_1", "ten_1", false, 100)
		err1 <- err
	}()
	<-entered
	go func() {
		_, err := svc.GetInbox(ctx2, "acc_1", "ten_1", false, 100)
		err2 <- err
	}()
	<-secondJoined

	cancel1()
	if err := <-err1; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller 1 err = %v, want context.Canceled", err)
	}
	select {
	case <-backendCanceled:
		t.Fatal("backend canceled while caller 2 was still waiting")
	default:
	}

	cancelStart := time.Now()
	cancel2()
	if err := <-err2; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller 2 err = %v, want context.Canceled", err)
	}
	select {
	case <-backendCanceled:
		if elapsed := time.Since(cancelStart); elapsed > 200*time.Millisecond {
			t.Fatalf("backend stayed active %v after all waiters canceled", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for backend cancellation after all waiters canceled")
	}

	fresh, err := svc.GetInbox(t.Context(), "acc_1", "ten_1", false, 100)
	if err != nil {
		t.Fatalf("fresh inbox read after canceled flight failed: %v", err)
	}
	if len(fresh.Decisions) != 1 || fresh.Decisions[0].DecisionID != "dec_acc_1" {
		t.Fatalf("fresh decisions = %+v, want dec_acc_1", fresh.Decisions)
	}
}
