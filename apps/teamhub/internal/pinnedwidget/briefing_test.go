package pinnedwidget

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func (f *fakeQueries) ListBriefingRooms(_ context.Context, p store.ListBriefingRoomsParams) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []string
	for _, id := range p.RoomIds {
		if f.sources[p.TenantID+"|"+p.OwnerActorID+"|"+id+"|msg"] {
			ids = append(ids, id)
		}
	}
	return ids, nil
}

func (f *fakeQueries) ListBriefingExcerpts(_ context.Context, _ store.ListBriefingExcerptsParams) ([]store.ListBriefingExcerptsRow, error) {
	var rows []store.ListBriefingExcerptsRow
	for _, prefix := range []string{"a", "b", "c", "d"} {
		rows = append(rows, store.ListBriefingExcerptsRow{Body: prefix + strings.Repeat("\u9879", 60)})
	}
	return rows, nil
}

func TestBriefingLifecycle(t *testing.T) {
	s, q := newTestService()
	ctx := context.Background()
	q.allowSource("tenant", "owner", "a", "msg")
	q.allowSource("tenant", "owner", "b", "msg")
	b := &Briefing{Days: 7, Seconds: 180, RoomIDs: []string{"b"}}
	input := CreateInput{SourceRoomID: "a", SourceMessageID: "msg", Title: "Commute", HTMLFragment: "<script>throw 1</script>", Summary: &Summary{Briefing: b}}
	w, err := s.Create(ctx, "tenant", "owner", input)
	if err != nil || strings.Contains(w.HTMLFragment, "script") {
		t.Fatal(w, err)
	}
	duplicate, err := s.Create(ctx, "tenant", "owner", input)
	if err != nil || duplicate.ID != w.ID {
		t.Fatal("duplicate", err)
	}
	if _, err = s.Outline(ctx, "other", "owner", w.ID, w.UpdatedAt, nil); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	if _, err = s.Outline(ctx, "tenant", "other", w.ID, w.UpdatedAt, nil); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
	b.Seconds = 45
	lines, err := s.Outline(ctx, "tenant", "owner", w.ID, w.UpdatedAt, b)
	if err != nil || len(lines) != 3 {
		t.Fatal(lines, err)
	}
	lines, err = s.Outline(ctx, "tenant", "owner", w.ID, w.UpdatedAt, nil)
	if err != nil || len(lines) != 4 {
		t.Fatal(lines, err)
	}
	patch := UpdateInput{Summary: &Summary{Briefing: b}}
	if _, err = s.Update(ctx, "tenant", "owner", w.ID, patch); !errors.Is(err, ErrConflict) {
		t.Fatal("legacy patch", err)
	}
	patch.ExpectedUpdatedAt = &w.UpdatedAt
	saved, err := s.Update(ctx, "tenant", "owner", w.ID, patch)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Update(ctx, "tenant", "owner", w.ID, patch); !errors.Is(err, ErrConflict) {
		t.Fatal("stale patch", err)
	}
	if err = s.Delete(ctx, "tenant", "owner", w.ID, &w.UpdatedAt); !errors.Is(err, ErrConflict) {
		t.Fatal("stale delete", err)
	}
	delete(q.sources, "tenant|owner|b|msg")
	if _, err = s.Outline(ctx, "tenant", "owner", w.ID, saved.UpdatedAt, nil); !errors.Is(err, ErrSourceNotFound) {
		t.Fatal("revoked", err)
	}
	list, err := s.List(ctx, "tenant", "owner")
	if err != nil || len(list.Items) != 0 {
		t.Fatal(list, err)
	}
	if err = s.Delete(ctx, "tenant", "owner", w.ID, &saved.UpdatedAt); err != nil {
		t.Fatal(err)
	}
}

func TestBriefingInvalidParameters(t *testing.T) {
	for _, b := range []Briefing{{0, 45, []string{"a"}}, {32, 45, []string{"a"}}, {7, 14, []string{"a"}}, {7, 301, []string{"a"}}, {7, 45, nil}, {7, 45, []string{"a", "a"}}} {
		if _, err := encodeAndValidateSummary(&Summary{Briefing: &b}); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("accepted %+v", b)
		}
	}
}

type revokeDuringRead struct{ *fakeQueries }

func (q revokeDuringRead) ListBriefingExcerpts(ctx context.Context, p store.ListBriefingExcerptsParams) ([]store.ListBriefingExcerptsRow, error) {
	rows, err := q.fakeQueries.ListBriefingExcerpts(ctx, p)
	q.mu.Lock()
	delete(q.sources, "ten|owner|room|msg")
	q.mu.Unlock()
	return rows, err
}

func TestBriefingRevokedDuringReadDropsAllLines(t *testing.T) {
	s, q := newTestService()
	q.allowSource("ten", "owner", "room", "msg")
	ctx := context.Background()
	w, err := s.Create(ctx, "ten", "owner", CreateInput{
		SourceRoomID: "room", SourceMessageID: "msg", Title: "Commute", HTMLFragment: "<div></div>",
		Summary: &Summary{Briefing: &Briefing{Days: 7, Seconds: 45, RoomIDs: []string{"room"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	s.inTx = func(_ context.Context, fn func(Queries) error) error { return fn(revokeDuringRead{q}) }
	lines, err := s.Outline(ctx, "ten", "owner", w.ID, w.UpdatedAt, nil)
	if !errors.Is(err, ErrSourceNotFound) || len(lines) != 0 {
		t.Fatal(lines, err)
	}
}

func TestBriefingUpdateAndDeleteShareVersion(t *testing.T) {
	t.Parallel()
	s, q := newTestService()
	ctx := context.Background()
	q.allowSource("tenant", "owner", "room", "msg")
	w, err := s.Create(ctx, "tenant", "owner", CreateInput{
		SourceRoomID: "room", SourceMessageID: "msg", Title: "Commute", HTMLFragment: "<div></div>",
		Summary: &Summary{Briefing: &Briefing{Days: 7, Seconds: 45, RoomIDs: []string{"room"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(ctx, "tenant", "owner", w.ID, nil); !errors.Is(err, ErrConflict) {
		t.Fatalf("unversioned delete: %v", err)
	}
	if err := s.Delete(ctx, "tenant", "other", w.ID, &w.UpdatedAt); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-owner delete: %v", err)
	}
	if err := s.Delete(ctx, "other", "owner", w.ID, &w.UpdatedAt); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant delete: %v", err)
	}
	start := make(chan struct{})
	updated, deleted := make(chan error, 1), make(chan error, 1)
	title := "On the train"
	go func() {
		<-start
		_, err := s.Update(ctx, "tenant", "owner", w.ID, UpdateInput{Title: &title, ExpectedUpdatedAt: &w.UpdatedAt})
		updated <- err
	}()
	go func() {
		<-start
		deleted <- s.Delete(ctx, "tenant", "owner", w.ID, &w.UpdatedAt)
	}()
	close(start)
	updateErr, deleteErr := <-updated, <-deleted
	result, err := s.List(ctx, "tenant", "owner")
	if err != nil {
		t.Fatal(err)
	}
	if updateErr == nil && errors.Is(deleteErr, ErrConflict) && len(result.Items) == 1 && result.Items[0].Title == title {
		return
	}
	if deleteErr == nil && errors.Is(updateErr, ErrNotFound) && len(result.Items) == 0 {
		return
	}
	t.Fatalf("update=%v delete=%v remaining=%+v", updateErr, deleteErr, result.Items)
}

func TestTimedExcerptKeepsWordsAndCapsSpokenLength(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		text, want string
		cost       time.Duration
	}{
		{"this week", "this week", 560 * time.Millisecond},
		{strings.Repeat("a ", 45), strings.TrimSpace(strings.Repeat("a ", 40)), 11200 * time.Millisecond},
		{strings.Repeat("work ", 37) + "review", strings.TrimSpace(strings.Repeat("work ", 37)), 10360 * time.Millisecond},
		{strings.Repeat("\u9879", 70), strings.Repeat("\u9879", 60), 15 * time.Second},
	} {
		got, cost := timedExcerpt(tc.text)
		if got != tc.want || cost != tc.cost {
			t.Fatalf("got %q (%s), want %q (%s)", got, cost, tc.want, tc.cost)
		}
	}
}
