package realtime

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"pgregory.net/rapid"
)

type propExecRecorder struct {
	calls int
	last  string
}

func (r *propExecRecorder) Exec(_ context.Context, _ string, args ...any) (pgconn.CommandTag, error) {
	r.calls++
	if len(args) >= 2 {
		if payload, ok := args[1].(string); ok {
			r.last = payload
		}
	}
	return pgconn.CommandTag{}, nil
}

// Regression commits: 30e2192bd
func TestPropertyBrokerTenantShardedRoutingAndRevocationIsolation(t *testing.T) {
	t.Parallel()
	validResources := slices.Sorted(maps.Keys(invalidationResources))

	rapid.Check(t, func(rt *rapid.T) {
		nTenants := rapid.IntRange(2, 5).Draw(rt, "n_tenants")
		tenants := make([]string, nTenants)
		for i := range nTenants {
			tenants[i] = fmt.Sprintf("tenant_%d", i)
		}

		roomToTenant := map[string]string{}
		nMappedRooms := rapid.IntRange(1, 5).Draw(rt, "n_mapped_rooms")
		mappedRooms := make([]string, nMappedRooms)
		for i := range nMappedRooms {
			roomID := fmt.Sprintf("room_mapped_%d", i)
			mappedRooms[i] = roomID
			roomToTenant[roomID] = tenants[rapid.IntRange(0, nTenants-1).Draw(rt, fmt.Sprintf("room_owner_%d", i))]
		}

		broker := NewBroker(32)
		broker.SetRoomTenantLookup(func(roomID string) (string, bool) {
			tid, ok := roomToTenant[roomID]
			return tid, ok
		})

		tenantSubs := make(map[string]*Subscription, nTenants)
		for _, tid := range tenants {
			sub := broker.Subscribe(HumanEventsTenantTopic(tid))
			defer sub.Close()
			tenantSubs[tid] = sub
		}
		globalSub := broker.Subscribe(HumanEventsTopic)
		defer globalSub.Close()
		tokenRevSub := broker.Subscribe(SessionTokenRevokedTopic("tok_abc"))
		defer tokenRevSub.Close()
		acctRevSub := broker.Subscribe(SessionAccountRevokedTopic("acct_1"))
		defer acctRevSub.Close()

		drainAll := func(sub *Subscription) []Event {
			var out []Event
			for {
				select {
				case ev := <-sub.Events():
					out = append(out, ev)
				default:
					return out
				}
			}
		}

		steps := rapid.IntRange(5, 25).Draw(rt, "steps")
		for step := range steps {
			kind := rapid.IntRange(0, 5).Draw(rt, fmt.Sprintf("ev_kind_%d", step))
			switch kind {
			case 0: // Tenant invalidation -> only that tenant + global.
				tid := tenants[rapid.IntRange(0, nTenants-1).Draw(rt, fmt.Sprintf("inv_t_%d", step))]
				res := rapid.SampledFrom(validResources).Draw(rt, fmt.Sprintf("inv_res_%d", step))
				seq := int64(0)
				if res == InvalidateRoom {
					seq = rapid.Int64Range(0, 50).Draw(rt, fmt.Sprintf("inv_seq_%d", step))
				}
				ev := Event{Topic: TenantTopic(tid), Kind: InvalidationKindPrefix + res, ResourceID: "res_1", Sequence: seq}
				broker.Publish(ev)

				for _, other := range tenants {
					got := drainAll(tenantSubs[other])
					if other == tid {
						if len(got) != 1 || got[0] != ev {
							rt.Fatalf("target tenant %s got %+v want [%+v]", other, got, ev)
						}
					} else if len(got) != 0 {
						rt.Fatalf("unrelated tenant %s received tenant %s invalidation: %+v", other, tid, got)
					}
				}
				if got := drainAll(globalSub); len(got) != 1 || got[0] != ev {
					rt.Fatalf("globalSub got %+v want [%+v]", got, ev)
				}
				if got := append(drainAll(tokenRevSub), drainAll(acctRevSub)...); len(got) != 0 {
					rt.Fatalf("revocation topics received invalidation: %+v", got)
				}

			case 1: // room.event with known tenant via roomTenantLookup.
				roomID := mappedRooms[rapid.IntRange(0, len(mappedRooms)-1).Draw(rt, fmt.Sprintf("lookup_room_%d", step))]
				owner := roomToTenant[roomID]
				ev := Event{Topic: "room:" + roomID, Kind: "room.event", ResourceID: "e1", Sequence: int64(step + 1)}
				broker.Publish(ev)

				for _, other := range tenants {
					got := drainAll(tenantSubs[other])
					if other == owner {
						if len(got) != 1 || got[0] != ev {
							rt.Fatalf("owner tenant %s got %+v want [%+v]", other, got, ev)
						}
					} else if len(got) != 0 {
						rt.Fatalf("unrelated tenant %s received lookup room.event for %s: %+v", other, owner, got)
					}
				}
				if got := drainAll(globalSub); len(got) != 1 || got[0] != ev {
					rt.Fatalf("globalSub got %+v want [%+v]", got, ev)
				}
				if got := append(drainAll(tokenRevSub), drainAll(acctRevSub)...); len(got) != 0 {
					rt.Fatalf("revocation topics received room.event: %+v", got)
				}

			case 2: // room.event with explicit TenantID.
				owner := tenants[rapid.IntRange(0, nTenants-1).Draw(rt, fmt.Sprintf("expl_t_%d", step))]
				ev := Event{Topic: "room:room_explicit", Kind: "room.event", ResourceID: "e2", Sequence: int64(step + 1), TenantID: owner}
				broker.Publish(ev)

				for _, other := range tenants {
					got := drainAll(tenantSubs[other])
					if other == owner {
						if len(got) != 1 || got[0] != ev {
							rt.Fatalf("explicit tenant %s got %+v want [%+v]", other, got, ev)
						}
					} else if len(got) != 0 {
						rt.Fatalf("unrelated tenant %s received explicit room.event for %s: %+v", other, owner, got)
					}
				}
				if got := drainAll(globalSub); len(got) != 1 || got[0] != ev {
					rt.Fatalf("globalSub got %+v want [%+v]", got, ev)
				}

			case 3: // room.event with unknown tenant -> fans out to ALL tenant prefixes + global, NOT revocations.
				ev := Event{Topic: "room:room_unknown", Kind: "room.event", ResourceID: "e3", Sequence: int64(step + 1)}
				broker.Publish(ev)

				for _, tid := range tenants {
					if got := drainAll(tenantSubs[tid]); len(got) != 1 || got[0] != ev {
						rt.Fatalf("tenant %s missed unknown-tenant room.event: got %+v", tid, got)
					}
				}
				if got := drainAll(globalSub); len(got) != 1 || got[0] != ev {
					rt.Fatalf("globalSub missed unknown-tenant room.event: got %+v", got)
				}
				if got := append(drainAll(tokenRevSub), drainAll(acctRevSub)...); len(got) != 0 {
					rt.Fatalf("revocation topics received unknown-tenant room.event: %+v", got)
				}

			case 4: // PublishAll -> reconciles all human/tenant topics, NEVER delivers to SessionRevokedTopicPrefix.
				broker.PublishAll()
				for _, tid := range tenants {
					got := drainAll(tenantSubs[tid])
					if len(got) != 1 || got[0].Kind != ReconcileKind {
						rt.Fatalf("tenant %s PublishAll got %+v want single reconcile", tid, got)
					}
				}
				if got := drainAll(globalSub); len(got) != 1 || got[0].Kind != ReconcileKind {
					rt.Fatalf("globalSub PublishAll got %+v want single reconcile", got)
				}
				if got := append(drainAll(tokenRevSub), drainAll(acctRevSub)...); len(got) != 0 {
					rt.Fatalf("PublishAll delivered to session-revocation topics: %+v", got)
				}

			case 5: // Revocation events stay strictly isolated to their own revocation topic.
				isToken := rapid.Bool().Draw(rt, fmt.Sprintf("rev_tok_%d", step))
				topic := SessionAccountRevokedTopic("acct_1")
				targetSub, otherRevSub := acctRevSub, tokenRevSub
				if isToken {
					topic = SessionTokenRevokedTopic("tok_abc")
					targetSub, otherRevSub = tokenRevSub, acctRevSub
				}
				ev := Event{Topic: topic, Kind: SessionRevokedKind}
				broker.Publish(ev)
				if got := drainAll(targetSub); len(got) != 1 || got[0] != ev {
					rt.Fatalf("target revocation sub got %+v want [%+v]", got, ev)
				}
				if got := drainAll(otherRevSub); len(got) != 0 {
					rt.Fatalf("other revocation sub received leaked event %+v", got)
				}
				for _, tid := range tenants {
					if got := drainAll(tenantSubs[tid]); len(got) != 0 {
						rt.Fatalf("tenant %s received leaked revocation %+v", tid, got)
					}
				}
				if got := drainAll(globalSub); len(got) != 0 {
					rt.Fatalf("globalSub received leaked revocation %+v", got)
				}
			}
		}
	})
}

// Regression commits: 2babefed1
func TestPropertyBrokerBoundedDrainAndWorkWakeIsolation(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		// Part A: Subscription.Drain(first) terminates under continuous publishing with len <= cap(events)+1.
		rawCap := rapid.IntRange(-2, 16).Draw(rt, "queue_cap")
		broker := NewBroker(rawCap)
		wantCap := max(1, rawCap)

		sub := broker.Subscribe(HumanEventsTopic)
		defer sub.Close()
		if cap(sub.events) != wantCap {
			rt.Fatalf("cap(sub.events)=%d want %d", cap(sub.events), wantCap)
		}

		stop := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			var seq int64 = 1
			for {
				select {
				case <-stop:
					return
				default:
					broker.Publish(Event{Topic: "room:r_cont", Kind: "room.event", ResourceID: "ev", Sequence: seq})
					seq++
				}
			}
		}()

		var first Event
		select {
		case first = <-sub.Events():
		case <-time.After(time.Second):
			close(stop)
			wg.Wait()
			rt.Fatal("timed out waiting for first continuous event")
		}

		drainDone := make(chan []Event, 1)
		go func() {
			drainDone <- sub.Drain(first)
		}()

		var burst []Event
		select {
		case burst = <-drainDone:
		case <-time.After(time.Second):
			close(stop)
			wg.Wait()
			rt.Fatal("Subscription.Drain livelocked under continuous publication")
		}
		close(stop)
		wg.Wait()

		if len(burst) < 1 || len(burst) > cap(sub.events)+1 {
			rt.Fatalf("Drain len=%d outside [1, %d]", len(burst), cap(sub.events)+1)
		}
		if burst[0] != first {
			rt.Fatalf("Drain[0]=%+v want %+v", burst[0], first)
		}

		// Part B: SetWorkWake isolation, nil removal, and PublishAll exclusion.
		b2 := NewBroker(8)
		workTopic := "work:" + rapid.StringMatching(`[a-z0-9_-]{1,10}`).Draw(rt, "work_topic")
		normalTopic := "room:" + rapid.StringMatching(`[a-z0-9_-]{1,10}`).Draw(rt, "normal_topic")

		workSub := b2.Subscribe(workTopic)
		defer workSub.Close()
		normalSub := b2.Subscribe(normalTopic)
		defer normalSub.Close()

		var normalWakes, reconnectWakes atomic.Int32
		hasWake := false

		ops := rapid.IntRange(4, 16).Draw(rt, "wake_ops")
		for i := range ops {
			op := rapid.IntRange(0, 3).Draw(rt, fmt.Sprintf("wop_%d", i))
			switch op {
			case 0: // Install wake
				b2.SetWorkWake(workTopic, func(reconnect bool) {
					if reconnect {
						reconnectWakes.Add(1)
					} else {
						normalWakes.Add(1)
					}
				})
				hasWake = true
			case 1: // Clear wake with nil
				b2.SetWorkWake(workTopic, nil)
				hasWake = false
			case 2: // Publish on workTopic
				beforeNorm := normalWakes.Load()
				ev := Event{Topic: workTopic, Kind: WorkReadyKind, ResourceID: "all"}
				b2.Publish(ev)
				if hasWake {
					if normalWakes.Load() != beforeNorm+1 {
						rt.Fatalf("active workWake not called on Publish")
					}
					select {
					case leaked := <-workSub.Events():
						rt.Fatalf("direct subscriber on workTopic received event while workWake active: %+v", leaked)
					default:
					}
				} else {
					if normalWakes.Load() != beforeNorm {
						rt.Fatalf("cleared workWake still invoked on Publish")
					}
					select {
					case got := <-workSub.Events():
						if got != ev {
							rt.Fatalf("direct subscriber got %+v want %+v", got, ev)
						}
					default:
						rt.Fatal("direct subscriber missed Publish after workWake cleared")
					}
				}
			case 3: // PublishAll
				beforeRec := reconnectWakes.Load()
				b2.PublishAll()
				// Normal topic always receives ReconcileKind.
				select {
				case got := <-normalSub.Events():
					if got.Kind != ReconcileKind {
						rt.Fatalf("normalSub PublishAll got %+v want reconcile", got)
					}
				default:
					rt.Fatal("normalSub missed PublishAll")
				}
				if hasWake {
					if reconnectWakes.Load() != beforeRec+1 {
						rt.Fatal("active workWake not called on PublishAll")
					}
					select {
					case leaked := <-workSub.Events():
						rt.Fatalf("PublishAll delivered to work-wake owned topic: %+v", leaked)
					default:
					}
				} else {
					if reconnectWakes.Load() != beforeRec {
						rt.Fatal("cleared workWake invoked on PublishAll")
					}
					select {
					case got := <-workSub.Events():
						if got.Kind != ReconcileKind {
							rt.Fatalf("cleared workTopic PublishAll got %+v want reconcile", got)
						}
					default:
						rt.Fatal("cleared workTopic subscriber missed PublishAll")
					}
				}
			}
		}
	})
}

// Regression commits: 2babefed1
func TestPropertyNotificationAndInvalidationControlCharAndCursorBounds(t *testing.T) {
	t.Parallel()
	validResources := slices.Sorted(maps.Keys(invalidationResources))
	nonRoomResources := make([]string, 0, len(validResources))
	for _, r := range validResources {
		if r != InvalidateRoom {
			nonRoomResources = append(nonRoomResources, r)
		}
	}
	safeIDGen := rapid.StringMatching(`[A-Za-z0-9_-]{1,24}`)
	badCharGen := rapid.SampledFrom([]string{"\r", "\n", "\x00"})

	injectBadChar := func(rt *rapid.T, s, label string) string {
		bad := badCharGen.Draw(rt, label+"_bad")
		pos := rapid.IntRange(0, len(s)).Draw(rt, label+"_pos")
		return s[:pos] + bad + s[pos:]
	}

	rapid.Check(t, func(rt *rapid.T) {
		tenantID := safeIDGen.Draw(rt, "tenant_id")
		resID := safeIDGen.Draw(rt, "res_id")
		ctxKey := safeIDGen.Draw(rt, "ctx_key")
		nonRoomRes := rapid.SampledFrom(nonRoomResources).Draw(rt, "non_room_res")
		posSeq := rapid.Int64Range(1, 10000).Draw(rt, "pos_seq")
		negVal := rapid.Int64Range(-10000, -1).Draw(rt, "neg_val")

		// 1. DecodeNotification: rejects \r, \n, \x00 in Topic/Kind/ResourceID, empty ResourceID,
		// negative Sequence/Revision, and non-zero Sequence on non-room invalidations.
		badNotifs := []Notification{
			{Topic: "room:" + injectBadChar(rt, resID, "dn_topic"), Kind: "room.event", ResourceID: resID, Sequence: posSeq},
			{Topic: "room:" + resID, Kind: "room.event" + badCharGen.Draw(rt, "dn_kind"), ResourceID: resID, Sequence: posSeq},
			{Topic: "room:" + resID, Kind: "room.event", ResourceID: injectBadChar(rt, resID, "dn_res"), Sequence: posSeq},
			{Topic: "room:" + resID, Kind: "room.event", ResourceID: "", Sequence: posSeq},
			{Topic: "room:" + resID, Kind: "room.event", ResourceID: resID, Sequence: negVal},
			{Topic: "room:" + resID, Kind: "room.event", ResourceID: resID, Sequence: posSeq, Revision: negVal},
			{Topic: TenantTopic(tenantID), Kind: InvalidationKindPrefix + nonRoomRes, ResourceID: resID, Sequence: posSeq},
			{Topic: TenantTopic(tenantID), Kind: InvalidationKindPrefix + InvalidateRoom, ResourceID: resID, Sequence: negVal},
			{Topic: TenantTopic(tenantID), Kind: InvalidationKindPrefix + InvalidateRoom, ResourceID: "", Sequence: posSeq},
			{Topic: TenantTopic(injectBadChar(rt, tenantID, "dn_inv_t")), Kind: InvalidationKindPrefix + nonRoomRes, ResourceID: resID},
			{Topic: AgentInboxWakeTopic, Kind: ContextPrepareKind, ResourceID: injectBadChar(rt, ctxKey, "dn_ctx")},
			{Topic: AgentInboxWakeTopic, Kind: "context.changed", ResourceID: ctxKey, Revision: negVal},
		}
		for idx, n := range badNotifs {
			raw, err := json.Marshal(n)
			if err != nil {
				rt.Fatalf("marshal badNotif %d: %v", idx, err)
			}
			if _, err := DecodeNotification(raw); err == nil {
				rt.Fatalf("DecodeNotification accepted invalid notification[%d]: %s", idx, raw)
			}
		}

		// Valid tenant invalidations round-trip through DecodeNotification -> Notification.Event() -> InvalidationFromEvent.
		validRes := rapid.SampledFrom(validResources).Draw(rt, "valid_res")
		validSeq := int64(0)
		if validRes == InvalidateRoom {
			validSeq = rapid.Int64Range(0, 1000).Draw(rt, "valid_room_seq")
		}
		goodNotif := Notification{
			Topic:      TenantTopic(tenantID),
			Kind:       InvalidationKindPrefix + validRes,
			ResourceID: resID,
			Sequence:   validSeq,
		}
		rawGood, _ := json.Marshal(goodNotif)
		decoded, err := DecodeNotification(rawGood)
		if err != nil || decoded != goodNotif {
			rt.Fatalf("DecodeNotification valid failed: got=%+v err=%v", decoded, err)
		}
		hint, ok := InvalidationFromEvent(decoded.Event())
		wantHint := Invalidation{TenantID: tenantID, Resource: validRes, ID: resID, RoomSeq: validSeq}
		if !ok || hint != wantHint {
			rt.Fatalf("InvalidationFromEvent round-trip got=(%+v, %v) want=(%+v, true)", hint, ok, wantHint)
		}

		// 2. NotifyContextPrepare: rejects empty, oversized, and \r/\n/\x00 without calling Exec; accepts valid keys.
		rec := &propExecRecorder{}
		badKeys := []string{
			"",
			injectBadChar(rt, ctxKey, "ncp_bad"),
			strings.Repeat("a", maxNotificationFieldBytes+1),
		}
		for _, badKey := range badKeys {
			if err := NotifyContextPrepare(context.Background(), rec, badKey); err == nil {
				rt.Fatalf("NotifyContextPrepare accepted invalid contextKey %q", badKey)
			}
		}
		if rec.calls != 0 {
			rt.Fatalf("NotifyContextPrepare invoked Exec %d times on invalid keys", rec.calls)
		}
		if err := NotifyContextPrepare(context.Background(), rec, ctxKey); err != nil {
			rt.Fatalf("NotifyContextPrepare rejected valid contextKey %q: %v", ctxKey, err)
		}
		if rec.calls != 1 {
			rt.Fatalf("NotifyContextPrepare Exec calls=%d want 1", rec.calls)
		}
		if dn, err := DecodeNotification([]byte(rec.last)); err != nil || dn.Event().ContextKey != ctxKey {
			rt.Fatalf("NotifyContextPrepare emitted invalid payload %q: dn=%+v err=%v", rec.last, dn, err)
		}

		// 3. Invalidate: rejects \r/\n/\x00, empty TenantID/ID, negative RoomSeq, and non-zero RoomSeq for non-room.
		notifier := &recordingNotifier{}
		badHints := []Invalidation{
			{TenantID: "", Resource: validRes, ID: resID},
			{TenantID: tenantID, Resource: validRes, ID: ""},
			{TenantID: injectBadChar(rt, tenantID, "inv_bad_t"), Resource: nonRoomRes, ID: resID},
			{TenantID: tenantID, Resource: nonRoomRes, ID: injectBadChar(rt, resID, "inv_bad_id")},
			{TenantID: tenantID, Resource: InvalidateRoom, ID: resID, RoomSeq: negVal},
			{TenantID: tenantID, Resource: nonRoomRes, ID: resID, RoomSeq: posSeq},
			{TenantID: strings.Repeat("t", maxNotificationFieldBytes+1), Resource: nonRoomRes, ID: resID},
			{TenantID: tenantID, Resource: nonRoomRes, ID: strings.Repeat("i", maxNotificationFieldBytes+1)},
		}
		for idx, bh := range badHints {
			if err := Invalidate(context.Background(), notifier, bh); err == nil {
				rt.Fatalf("Invalidate accepted bad hint[%d]: %+v", idx, bh)
			}
		}
		if len(notifier.sent) != 0 {
			rt.Fatalf("Invalidate published %d rejected hints", len(notifier.sent))
		}
		if err := Invalidate(context.Background(), notifier, wantHint); err != nil {
			rt.Fatalf("Invalidate rejected valid hint %+v: %v", wantHint, err)
		}
		if len(notifier.sent) != 1 || notifier.sent[0].Topic != TenantTopic(tenantID) || notifier.sent[0].Sequence != validSeq {
			rt.Fatalf("Invalidate published unexpected params: %+v", notifier.sent)
		}

		// 4. InvalidationFromEvent: rejects \r/\n/\x00, empty fields, negative Sequence, and non-zero Sequence on non-room.
		badEvents := []Event{
			{Topic: "tenant:", Kind: InvalidationKindPrefix + nonRoomRes, ResourceID: resID},
			{Topic: TenantTopic(tenantID), Kind: InvalidationKindPrefix + nonRoomRes, ResourceID: ""},
			{Topic: TenantTopic(injectBadChar(rt, tenantID, "ife_t")), Kind: InvalidationKindPrefix + nonRoomRes, ResourceID: resID},
			{Topic: TenantTopic(tenantID), Kind: InvalidationKindPrefix + nonRoomRes, ResourceID: injectBadChar(rt, resID, "ife_id")},
			{Topic: TenantTopic(tenantID), Kind: InvalidationKindPrefix + nonRoomRes + badCharGen.Draw(rt, "ife_k"), ResourceID: resID},
			{Topic: TenantTopic(tenantID), Kind: InvalidationKindPrefix + InvalidateRoom, ResourceID: resID, Sequence: negVal},
			{Topic: TenantTopic(tenantID), Kind: InvalidationKindPrefix + nonRoomRes, ResourceID: resID, Sequence: posSeq},
		}
		for idx, be := range badEvents {
			if _, ok := InvalidationFromEvent(be); ok {
				rt.Fatalf("InvalidationFromEvent accepted bad event[%d]: %+v", idx, be)
			}
		}
	})
}
