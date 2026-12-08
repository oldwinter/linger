package collaboration

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"pgregory.net/rapid"
)

// Regression commits: 9bd230220
func TestPropertySortedUniqueUploadObjectKeys(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		keyPool := []string{"", "obj_a", "obj_b", "obj_c", "obj_d", "obj_e", "obj_0", "obj_z"}
		n := rapid.IntRange(0, 12).Draw(t, "n_uploads")
		uploads := make([]messageAttachmentCredential, n)
		hasEmpty := false
		seen := make(map[string]struct{}, n)
		hasDup := false

		useArbitrary := rapid.Bool().Draw(t, "use_arbitrary")
		for i := range n {
			var key string
			if useArbitrary {
				key = rapid.StringMatching(`[a-z0-9/_-]{0,16}`).Draw(t, fmt.Sprintf("k%d", i))
			} else {
				key = rapid.SampledFrom(keyPool).Draw(t, fmt.Sprintf("pk%d", i))
			}
			uploads[i] = messageAttachmentCredential{ObjectKey: key}
			if key == "" {
				hasEmpty = true
			}
			if _, ok := seen[key]; ok {
				hasDup = true
			}
			seen[key] = struct{}{}
		}

		got, err := sortedUniqueUploadObjectKeys(uploads)
		if hasEmpty || hasDup {
			if !errors.Is(err, ErrAttachmentUploadUnavailable) {
				t.Fatalf("uploads=%+v err=%v, want ErrAttachmentUploadUnavailable (hasEmpty=%v hasDup=%v)", uploads, err, hasEmpty, hasDup)
			}
			return
		}
		if err != nil {
			t.Fatalf("valid distinct uploads=%+v failed: %v", uploads, err)
		}
		if len(got) != n {
			t.Fatalf("len(got)=%d, want %d", len(got), n)
		}
		for i := 1; i < len(got); i++ {
			if !(got[i-1] < got[i]) {
				t.Fatalf("keys not strictly ascending at %d: %v", i, got)
			}
		}
		gotSet := make(map[string]struct{}, len(got))
		for _, k := range got {
			gotSet[k] = struct{}{}
		}
		if len(gotSet) != len(seen) {
			t.Fatalf("output key set size=%d, want %d", len(gotSet), len(seen))
		}
		for k := range seen {
			if _, ok := gotSet[k]; !ok {
				t.Fatalf("missing key %q in output %v", k, got)
			}
		}

		// Permutation invariance: reversing or rotating uploads yields identical canonical lock order.
		if n > 1 {
			permuted := slices.Clone(uploads)
			slices.Reverse(permuted)
			permKeys, permErr := sortedUniqueUploadObjectKeys(permuted)
			if permErr != nil || !slices.Equal(permKeys, got) {
				t.Fatalf("permutation invariance failed: orig=%v perm=%v err=%v", got, permKeys, permErr)
			}
		}
	})
}

// Regression commits: 9bd230220
func TestPropertyRoomListItemModelPreviewSliceBounds(t *testing.T) {
	t.Parallel()

	genStringSlice := func(t *rapid.T, label string) []string {
		if rapid.Bool().Draw(t, label+"_nil") {
			return nil
		}
		n := rapid.IntRange(0, 12).Draw(t, label+"_len")
		out := make([]string, n)
		for i := range n {
			out[i] = rapid.StringMatching(`[A-Za-z0-9_-]{1,12}`).Draw(t, fmt.Sprintf("%s_%d", label, i))
		}
		return out
	}

	rapid.Check(t, func(t *rapid.T) {
		ids := genStringSlice(t, "ids")
		kinds := genStringSlice(t, "kinds")
		names := genStringSlice(t, "names")

		now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
		row := store.ListRoomsForTenantAccountRow{
			ID:                 "room_1",
			TenantID:           "tenant_" + rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "tenant"),
			Name:               "Room",
			CreatedAt:          pgtype.Timestamptz{Time: now, Valid: true},
			UpdatedAt:          pgtype.Timestamptz{Time: now, Valid: true},
			HasLeft:            rapid.Bool().Draw(t, "has_left"),
			IsDirect:           rapid.Bool().Draw(t, "is_direct"),
			IsThread:           rapid.Bool().Draw(t, "is_thread"),
			MemberPreviewIds:   ids,
			MemberPreviewKinds: kinds,
			MemberPreviewNames: names,
		}
		creator := store.Actor{
			ID:          "actor_creator",
			TenantID:    row.TenantID,
			Kind:        "human",
			DisplayName: "Creator",
		}

		model := roomListItemModel(row, creator)
		wantLen := min(len(ids), len(kinds), len(names))
		if wantLen == 0 {
			if model.MemberPreview != nil {
				t.Fatalf("MemberPreview=%+v, want nil when min slice len is 0 (ids=%d kinds=%d names=%d)",
					model.MemberPreview, len(ids), len(kinds), len(names))
			}
			return
		}
		if model.MemberPreview == nil {
			t.Fatalf("MemberPreview=nil, want %d entries", wantLen)
		}
		preview := *model.MemberPreview
		if len(preview) != wantLen {
			t.Fatalf("len(MemberPreview)=%d, want %d (ids=%d kinds=%d names=%d)",
				len(preview), wantLen, len(ids), len(kinds), len(names))
		}
		for i := range wantLen {
			got := preview[i]
			if got.Id != ids[i] || got.TenantId != row.TenantID ||
				got.Kind != httpapi.ActorKind(kinds[i]) || got.DisplayName != names[i] {
				t.Fatalf("preview[%d] = %+v, want (%q, %q, %q, %q)",
					i, got, ids[i], row.TenantID, kinds[i], names[i])
			}
		}
	})
}

type adversarialHistoryReader struct {
	mu           sync.Mutex
	calls        int
	seenCursors  []string
	mode         string // "cycle", "endless", "finite", "cancel_mid"
	prefixLen    int
	cycleLen     int
	finitePages  int
	cancelAfter  int
	cancelFunc   context.CancelFunc
	matchTurnID  string
	matchEvery   int
	statusOnLast string
}

func (r *adversarialHistoryReader) ReadRuntimeHistory(
	_ context.Context,
	_ roomagent.RuntimeContextTarget,
	options roomagent.RuntimeHistoryReadOptions,
) (roomagent.RuntimeHistory, error) {
	r.mu.Lock()
	r.calls++
	callNum := r.calls
	cur := ""
	if options.Cursor != nil {
		cur = *options.Cursor
	}
	r.seenCursors = append(r.seenCursors, cur)
	cancelFn := r.cancelFunc
	cancelAfter := r.cancelAfter
	r.mu.Unlock()

	if r.mode == "cancel_mid" && cancelFn != nil && callNum == cancelAfter {
		cancelFn()
	}

	var prevCursor string
	switch r.mode {
	case "cycle":
		// Chain: "" -> c_1 -> ... -> c_(prefix+cycle-1) -> c_(prefix+1) (or self-loop when cycleLen==1)
		totalBeforeRepeat := r.prefixLen + r.cycleLen
		if callNum < totalBeforeRepeat {
			prevCursor = fmt.Sprintf("c_%d", callNum)
		} else {
			loopTarget := r.prefixLen
			if loopTarget < 1 {
				loopTarget = 1
			}
			prevCursor = fmt.Sprintf("c_%d", loopTarget)
		}
	case "endless", "cancel_mid":
		prevCursor = fmt.Sprintf("endless_%d", callNum)
	case "finite":
		if callNum < r.finitePages {
			prevCursor = fmt.Sprintf("fin_%d", callNum)
		} else {
			prevCursor = ""
		}
	}

	status := "available"
	if r.mode == "finite" && callNum == r.finitePages && r.statusOnLast != "" {
		status = r.statusOnLast
	}

	ordinalBase := (maxMessageActivityHistoryPages + 50 - callNum) * 10
	rec := roomagent.RuntimeHistoryRecord{
		Ordinal:  ordinalBase,
		TurnID:   "turn_other",
		Category: "message",
	}
	if r.matchEvery > 0 && callNum%r.matchEvery == 0 {
		rec.TurnID = r.matchTurnID
		rec.ToolCallID = "call_match"
	}

	return roomagent.RuntimeHistory{
		Status:         status,
		ProviderKind:   "codex",
		PreviousCursor: prevCursor,
		Records:        []roomagent.RuntimeHistoryRecord{rec},
	}, nil
}

// Regression commits: 9bd230220
func TestPropertyMessageActivityPaginationCapAndCancellation(t *testing.T) {
	t.Parallel()

	target := roomagent.RuntimeContextTarget{TenantID: "tenant_1", ContextKey: "ctx_1"}

	t.Run("cyclic_and_endless_cursors_respect_page_cap", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			mode := rapid.SampledFrom([]string{"cycle", "endless", "finite"}).Draw(t, "mode")
			prefixLen := rapid.IntRange(0, 15).Draw(t, "prefix_len")
			cycleLen := rapid.IntRange(1, 20).Draw(t, "cycle_len")
			finitePages := rapid.IntRange(1, 30).Draw(t, "finite_pages")

			readerFind := &adversarialHistoryReader{
				mode:        mode,
				prefixLen:   prefixLen,
				cycleLen:    cycleLen,
				finitePages: finitePages,
				matchTurnID: "turn_target",
				matchEvery:  rapid.IntRange(0, 5).Draw(t, "match_every"),
			}
			_, err := findMessageActivityIdentity(
				context.Background(), readerFind, target,
				map[string]struct{}{"call_match": {}}, []string{"turn_target"}, nil,
			)
			if err != nil {
				t.Fatalf("findMessageActivityIdentity(mode=%s) err=%v", mode, err)
			}
			if readerFind.calls > maxMessageActivityHistoryPages {
				t.Fatalf("findMessageActivityIdentity exceeded page cap: calls=%d > %d", readerFind.calls, maxMessageActivityHistoryPages)
			}
			// Never request any non-empty cursor more than once.
			seenReq := map[string]struct{}{}
			for _, c := range readerFind.seenCursors {
				if c == "" {
					continue
				}
				if _, dup := seenReq[c]; dup {
					t.Fatalf("findMessageActivityIdentity re-requested duplicate cursor %q", c)
				}
				seenReq[c] = struct{}{}
			}
			if mode == "cycle" && readerFind.calls >= maxMessageActivityHistoryPages {
				t.Fatalf("cyclic cursor (prefix=%d cycle=%d) did not stop early: calls=%d", prefixLen, cycleLen, readerFind.calls)
			}
			if mode == "endless" && readerFind.calls != maxMessageActivityHistoryPages {
				t.Fatalf("endless cursor made %d calls, want %d", readerFind.calls, maxMessageActivityHistoryPages)
			}

			// Now verify readMessageActivityRecords under the same topology.
			readerRead := &adversarialHistoryReader{
				mode:        mode,
				prefixLen:   prefixLen,
				cycleLen:    cycleLen,
				finitePages: finitePages,
				matchTurnID: "turn_target",
				matchEvery:  0, // Keep unmatched so endless chains exercise full cap + truncated=true.
			}
			identity := messageActivityIdentity{
				callIDs: map[string]struct{}{"call_match": {}},
				turnIDs: map[string]struct{}{"turn_target": {}},
			}
			records, truncated, err := readMessageActivityRecords(context.Background(), readerRead, target, identity)
			if err != nil {
				t.Fatalf("readMessageActivityRecords(mode=%s) err=%v", mode, err)
			}
			if readerRead.calls > maxMessageActivityHistoryPages {
				t.Fatalf("readMessageActivityRecords exceeded page cap: calls=%d > %d", readerRead.calls, maxMessageActivityHistoryPages)
			}
			if mode == "endless" && (!truncated || readerRead.calls != maxMessageActivityHistoryPages) {
				t.Fatalf("endless readMessageActivityRecords: truncated=%v calls=%d, want true and %d", truncated, readerRead.calls, maxMessageActivityHistoryPages)
			}
			if mode == "cycle" && readerRead.calls >= maxMessageActivityHistoryPages {
				t.Fatalf("cyclic readMessageActivityRecords did not break early: calls=%d", readerRead.calls)
			}
			if len(records) > messageActivityRecordLimit {
				t.Fatalf("records exceeded limit: %d > %d", len(records), messageActivityRecordLimit)
			}
			for i := 1; i < len(records); i++ {
				if records[i-1].Ordinal > records[i].Ordinal {
					t.Fatalf("records not sorted by Ordinal at %d: %d > %d", i, records[i-1].Ordinal, records[i].Ordinal)
				}
			}
		})
	})

	t.Run("context_cancellation_aborts_promptly", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Pre-canceled context makes zero calls.
			preCtx, preCancel := context.WithCancel(context.Background())
			preCancel()
			readerZero := &adversarialHistoryReader{mode: "endless"}
			if _, err := findMessageActivityIdentity(preCtx, readerZero, target, map[string]struct{}{"c": {}}, nil, nil); !errors.Is(err, context.Canceled) {
				t.Fatalf("pre-canceled findMessageActivityIdentity err=%v, want context.Canceled", err)
			}
			if readerZero.calls != 0 {
				t.Fatalf("pre-canceled find made %d calls, want 0", readerZero.calls)
			}
			identity := messageActivityIdentity{
				callIDs: map[string]struct{}{"c": {}},
				turnIDs: map[string]struct{}{"t": {}},
			}
			if _, _, err := readMessageActivityRecords(preCtx, readerZero, target, identity); !errors.Is(err, context.Canceled) {
				t.Fatalf("pre-canceled readMessageActivityRecords err=%v, want context.Canceled", err)
			}
			if readerZero.calls != 0 {
				t.Fatalf("pre-canceled read made %d calls, want 0", readerZero.calls)
			}

			// Mid-flight cancellation aborts before fetching any page after cancellation.
			cancelAfter := rapid.IntRange(1, maxMessageActivityHistoryPages-1).Draw(t, "cancel_after")

			ctx1, cancel1 := context.WithCancel(context.Background())
			defer cancel1()
			readerMid1 := &adversarialHistoryReader{mode: "cancel_mid", cancelAfter: cancelAfter, cancelFunc: cancel1}
			if _, err := findMessageActivityIdentity(ctx1, readerMid1, target, map[string]struct{}{"c": {}}, nil, nil); !errors.Is(err, context.Canceled) {
				t.Fatalf("mid-flight canceled find err=%v, want context.Canceled", err)
			}
			if readerMid1.calls != cancelAfter {
				t.Fatalf("mid-flight canceled find made %d calls, want %d", readerMid1.calls, cancelAfter)
			}

			ctx2, cancel2 := context.WithCancel(context.Background())
			defer cancel2()
			readerMid2 := &adversarialHistoryReader{mode: "cancel_mid", cancelAfter: cancelAfter, cancelFunc: cancel2}
			if _, _, err := readMessageActivityRecords(ctx2, readerMid2, target, identity); !errors.Is(err, context.Canceled) {
				t.Fatalf("mid-flight canceled read err=%v, want context.Canceled", err)
			}
			if readerMid2.calls != cancelAfter {
				t.Fatalf("mid-flight canceled read made %d calls, want %d", readerMid2.calls, cancelAfter)
			}
		})
	})
}
