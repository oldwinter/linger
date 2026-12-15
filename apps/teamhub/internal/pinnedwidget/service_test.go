package pinnedwidget

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakeQueries struct {
	mu          sync.Mutex
	rows        map[string]store.PinnedWidget
	sources     map[string]bool
	routines    map[string]store.HasPinnedWidgetRoutineAccessRow
	routineRuns map[string]store.ListLatestRoutineRunsByRoutineIDsRow
	shares      map[string]store.LivePanelShare
	clock       time.Time
}

func newFakeQueries() *fakeQueries {
	return &fakeQueries{
		rows:        make(map[string]store.PinnedWidget),
		sources:     make(map[string]bool),
		routines:    make(map[string]store.HasPinnedWidgetRoutineAccessRow),
		routineRuns: make(map[string]store.ListLatestRoutineRunsByRoutineIDsRow),
		shares:      make(map[string]store.LivePanelShare),
		clock:       time.Date(2026, 12, 7, 14, 0, 0, 0, time.UTC),
	}
}

func (f *fakeQueries) allowRoutine(tenantID, ownerActorID, routineID, roomID, name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.routines[tenantID+"|"+ownerActorID+"|"+routineID] = store.HasPinnedWidgetRoutineAccessRow{
		ID:      routineID,
		RoomID:  roomID,
		Name:    name,
		Enabled: true,
	}
}

func (f *fakeQueries) setLatestRoutineRun(routineID, status string, at time.Time, summary string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ts := pgtype.Timestamptz{Time: at, Valid: true}
	f.routineRuns[routineID] = store.ListLatestRoutineRunsByRoutineIDsRow{
		RoutineID:  routineID,
		Status:     status,
		StartedAt:  ts,
		FinishedAt: ts,
		Summary:    summary,
	}
}

func (f *fakeQueries) allowSource(tenantID, ownerActorID, roomID, messageID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sources[tenantID+"|"+ownerActorID+"|"+roomID+"|"+messageID] = true
}

func (f *fakeQueries) LockPinnedWidgetsOwner(context.Context, store.LockPinnedWidgetsOwnerParams) error {
	return nil
}

func (f *fakeQueries) HasPinnedWidgetSourceAccess(_ context.Context, arg store.HasPinnedWidgetSourceAccessParams) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := arg.TenantID + "|" + arg.OwnerActorID + "|" + arg.SourceRoomID + "|" + arg.SourceMessageID
	if !f.sources[key] {
		return "", pgx.ErrNoRows
	}
	return arg.SourceMessageID, nil
}

func (f *fakeQueries) ListPinnedWidgetsByOwner(_ context.Context, arg store.ListPinnedWidgetsByOwnerParams) ([]store.PinnedWidget, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]store.PinnedWidget, 0)
	for _, r := range f.rows {
		if r.TenantID == arg.TenantID && r.OwnerActorID == arg.OwnerActorID {
			out = append(out, r)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Time.Equal(out[j].CreatedAt.Time) {
			return out[i].CreatedAt.Time.After(out[j].CreatedAt.Time)
		}
		return out[i].ID > out[j].ID
	})
	if int(arg.LimitRows) < len(out) {
		out = out[:arg.LimitRows]
	}
	return out, nil
}

func (f *fakeQueries) GetPinnedWidgetByIDForOwner(_ context.Context, arg store.GetPinnedWidgetByIDForOwnerParams) (store.PinnedWidget, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	row, ok := f.rows[arg.ID]
	if !ok || row.TenantID != arg.TenantID || row.OwnerActorID != arg.OwnerActorID {
		return store.PinnedWidget{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeQueries) CountPinnedWidgetsByOwner(_ context.Context, arg store.CountPinnedWidgetsByOwnerParams) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var n int64
	for _, r := range f.rows {
		if r.TenantID == arg.TenantID && r.OwnerActorID == arg.OwnerActorID {
			n++
		}
	}
	return n, nil
}

func (f *fakeQueries) CountDesktopPinnedWidgetsByOwner(_ context.Context, arg store.CountDesktopPinnedWidgetsByOwnerParams) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var n int64
	for _, r := range f.rows {
		if r.TenantID == arg.TenantID && r.OwnerActorID == arg.OwnerActorID && r.DesktopPinned {
			n++
		}
	}
	return n, nil
}

func (f *fakeQueries) HasPinnedWidgetRoutineAccess(_ context.Context, arg store.HasPinnedWidgetRoutineAccessParams) (store.HasPinnedWidgetRoutineAccessRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	row, ok := f.routines[arg.TenantID+"|"+arg.OwnerActorID+"|"+arg.RoutineID]
	if !ok {
		return store.HasPinnedWidgetRoutineAccessRow{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeQueries) ListLatestRoutineRunsByRoutineIDs(_ context.Context, arg store.ListLatestRoutineRunsByRoutineIDsParams) ([]store.ListLatestRoutineRunsByRoutineIDsRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.ListLatestRoutineRunsByRoutineIDsRow
	for _, rid := range arg.RoutineIds {
		if run, ok := f.routineRuns[rid]; ok {
			out = append(out, run)
		}
	}
	return out, nil
}

func (f *fakeQueries) InsertLivePanelShare(_ context.Context, arg store.InsertLivePanelShareParams) (store.LivePanelShare, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clock = f.clock.Add(time.Second)
	ts := pgtype.Timestamptz{Time: f.clock, Valid: true}
	row := store.LivePanelShare{
		ID:                   arg.ID,
		TenantID:             arg.TenantID,
		WidgetID:             arg.WidgetID,
		OwnerActorID:         arg.OwnerActorID,
		TokenHash:            append([]byte(nil), arg.TokenHash...),
		Title:                arg.Title,
		Description:          arg.Description,
		SnapshotSpecJson:     append([]byte(nil), arg.SnapshotSpecJson...),
		SnapshotHtml:         arg.SnapshotHtml,
		CompanionSlug:        arg.CompanionSlug,
		CompanionPublicUrl:   arg.CompanionPublicUrl,
		AllowTeamLiveRefresh: arg.AllowTeamLiveRefresh,
		CreatedAt:            ts,
		UpdatedAt:            ts,
	}
	f.shares[row.ID] = row
	return row, nil
}

func (f *fakeQueries) ListLivePanelSharesByWidget(_ context.Context, arg store.ListLivePanelSharesByWidgetParams) ([]store.LivePanelShare, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.LivePanelShare
	for _, s := range f.shares {
		if s.TenantID == arg.TenantID && s.OwnerActorID == arg.OwnerActorID && s.WidgetID == arg.WidgetID && !s.RevokedAt.Valid {
			out = append(out, s)
		}
	}
	return out, nil
}

func (f *fakeQueries) RevokeLivePanelShare(_ context.Context, arg store.RevokeLivePanelShareParams) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	s, ok := f.shares[arg.ID]
	if !ok || s.TenantID != arg.TenantID || s.OwnerActorID != arg.OwnerActorID || s.WidgetID != arg.WidgetID || s.RevokedAt.Valid {
		return 0, nil
	}
	f.clock = f.clock.Add(time.Second)
	s.RevokedAt = pgtype.Timestamptz{Time: f.clock, Valid: true}
	s.UpdatedAt = s.RevokedAt
	f.shares[s.ID] = s
	return 1, nil
}

func (f *fakeQueries) GetActiveLivePanelShareByTokenHash(_ context.Context, tokenHash []byte) (store.GetActiveLivePanelShareByTokenHashRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.shares {
		if !s.RevokedAt.Valid && string(s.TokenHash) == string(tokenHash) {
			w, ok := f.rows[s.WidgetID]
			if !ok {
				return store.GetActiveLivePanelShareByTokenHashRow{}, pgx.ErrNoRows
			}
			return store.GetActiveLivePanelShareByTokenHashRow{
				ID:                   s.ID,
				TenantID:             s.TenantID,
				WidgetID:             s.WidgetID,
				OwnerActorID:         s.OwnerActorID,
				TokenHash:            s.TokenHash,
				Title:                s.Title,
				Description:          s.Description,
				SnapshotSpecJson:     s.SnapshotSpecJson,
				SnapshotHtml:         s.SnapshotHtml,
				CompanionSlug:        s.CompanionSlug,
				CompanionPublicUrl:   s.CompanionPublicUrl,
				AllowTeamLiveRefresh: s.AllowTeamLiveRefresh,
				CreatedAt:            s.CreatedAt,
				UpdatedAt:            s.UpdatedAt,
				RevokedAt:            s.RevokedAt,
				LiveTitle:            w.Title,
				LiveTemplateKind:     w.TemplateKind,
				LivePanelSpecJson:    w.PanelSpecJson,
				LiveHtmlFragment:     w.HtmlFragment,
				LiveLastRefreshedAt:  w.LastRefreshedAt,
				LiveUpdatedAt:        w.UpdatedAt,
			}, nil
		}
	}
	return store.GetActiveLivePanelShareByTokenHashRow{}, pgx.ErrNoRows
}

func (f *fakeQueries) InsertPinnedWidget(_ context.Context, arg store.InsertPinnedWidgetParams) (store.PinnedWidget, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clock = f.clock.Add(time.Second)
	ts := pgtype.Timestamptz{Time: f.clock, Valid: true}
	row := store.PinnedWidget{
		ID:               arg.ID,
		TenantID:         arg.TenantID,
		OwnerActorID:     arg.OwnerActorID,
		SourceRoomID:     arg.SourceRoomID,
		SourceMessageID:  arg.SourceMessageID,
		Title:            arg.Title,
		HtmlFragment:     arg.HtmlFragment,
		SummaryJson:      append([]byte(nil), arg.SummaryJson...),
		SizePreset:       arg.SizePreset,
		DesktopPinned:    arg.DesktopPinned,
		PanelKind:        arg.PanelKind,
		TemplateKind:     arg.TemplateKind,
		DockHome:         arg.DockHome,
		DockSidebar:      arg.DockSidebar,
		PanelSpecJson:    append([]byte(nil), arg.PanelSpecJson...),
		BoundRoutineID:   arg.BoundRoutineID,
		LastRefreshedAt:  arg.LastRefreshedAt,
		RefreshStatus:    arg.RefreshStatus,
		RefreshErrorCode: arg.RefreshErrorCode,
		CreatedAt:        ts,
		UpdatedAt:        ts,
	}
	f.rows[row.ID] = row
	return row, nil
}

func (f *fakeQueries) UpdatePinnedWidget(_ context.Context, arg store.UpdatePinnedWidgetParams) (store.PinnedWidget, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	row, ok := f.rows[arg.ID]
	if !ok || row.TenantID != arg.TenantID || row.OwnerActorID != arg.OwnerActorID {
		return store.PinnedWidget{}, pgx.ErrNoRows
	}
	f.clock = f.clock.Add(time.Second)
	row.Title = arg.Title
	row.HtmlFragment = arg.HtmlFragment
	row.SizePreset = arg.SizePreset
	row.DesktopPinned = arg.DesktopPinned
	row.SummaryJson = append([]byte(nil), arg.SummaryJson...)
	row.PanelKind = arg.PanelKind
	row.TemplateKind = arg.TemplateKind
	row.DockHome = arg.DockHome
	row.DockSidebar = arg.DockSidebar
	row.PanelSpecJson = append([]byte(nil), arg.PanelSpecJson...)
	row.BoundRoutineID = arg.BoundRoutineID
	row.LastRefreshedAt = arg.LastRefreshedAt
	row.RefreshStatus = arg.RefreshStatus
	row.RefreshErrorCode = arg.RefreshErrorCode
	row.UpdatedAt = pgtype.Timestamptz{Time: f.clock, Valid: true}
	f.rows[row.ID] = row
	return row, nil
}

func (f *fakeQueries) DeletePinnedWidget(_ context.Context, arg store.DeletePinnedWidgetParams) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	row, ok := f.rows[arg.ID]
	if !ok || row.TenantID != arg.TenantID || row.OwnerActorID != arg.OwnerActorID {
		return 0, nil
	}
	delete(f.rows, arg.ID)
	return 1, nil
}

func newTestService() (*Service, *fakeQueries) {
	fq := newFakeQueries()
	var seq int
	var seqMu sync.Mutex
	var txMu sync.Mutex
	svc := NewServiceWithRunner(
		fq,
		func(_ context.Context, fn func(q Queries) error) error {
			txMu.Lock()
			defer txMu.Unlock()
			return fn(fq)
		},
		func() string {
			seqMu.Lock()
			defer seqMu.Unlock()
			seq++
			return fmt.Sprintf("pinned_widget_%03d", seq)
		},
		nil,
	)
	return svc, fq
}

func TestCreateListUpdateDeleteAndOwnerIsolation(t *testing.T) {
	svc, fq := newTestService()
	fq.allowSource("ten_1", "actor_a", "room_1", "msg_1")
	ctx := context.Background()

	preset := SizePresetMedium
	pin := true
	created, err := svc.Create(ctx, "ten_1", "actor_a", CreateInput{
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "Sprint Burndown",
		HTMLFragment:    "<div>72% done</div>",
		Summary: &Summary{
			Headline: "On track",
			Metrics: []SummaryMetric{
				{Label: "Done", Value: "72%", Tone: "positive"},
			},
			UpdatedLabel: "2m ago",
		},
		SizePreset:    &preset,
		DesktopPinned: &pin,
	})
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if created.SizePreset != SizePresetMedium || !created.DesktopPinned {
		t.Fatalf("unexpected created widget: %+v", created)
	}

	// Cross-owner and cross-tenant reads/mutations return ErrNotFound (zero IDOR).
	newTitle := "Hijacked"
	if _, err := svc.Update(ctx, "ten_1", "actor_b", created.ID, UpdateInput{Title: &newTitle}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-owner Update err = %v, want ErrNotFound", err)
	}
	if _, err := svc.Update(ctx, "ten_2", "actor_a", created.ID, UpdateInput{Title: &newTitle}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant Update err = %v, want ErrNotFound", err)
	}
	if err := svc.Delete(ctx, "ten_1", "actor_b", created.ID, nil); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-owner Delete err = %v, want ErrNotFound", err)
	}

	// Non-member source reference fails closed with ErrSourceNotFound.
	if _, err := svc.Create(ctx, "ten_1", "actor_b", CreateInput{
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "Snooped",
		HTMLFragment:    "<div>x</div>",
	}); !errors.Is(err, ErrSourceNotFound) {
		t.Fatalf("non-member Create err = %v, want ErrSourceNotFound", err)
	}

	listed, err := svc.List(ctx, "ten_1", "actor_a")
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	if len(listed.Items) != 1 || listed.DesktopPinnedCount != 1 || listed.MaxWidgets != MaxWidgetsPerOwner || listed.MaxDesktopPinned != MaxDesktopPinnedPerOwner {
		t.Fatalf("unexpected list result: %+v", listed)
	}

	wide := SizePresetWide
	unpin := false
	updated, err := svc.Update(ctx, "ten_1", "actor_a", created.ID, UpdateInput{
		SizePreset:    &wide,
		DesktopPinned: &unpin,
	})
	if err != nil {
		t.Fatalf("Update failed: %v", err)
	}
	if updated.SizePreset != SizePresetWide || updated.DesktopPinned {
		t.Fatalf("unexpected updated widget: %+v", updated)
	}

	if err := svc.Delete(ctx, "ten_1", "actor_a", created.ID, nil); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	if err := svc.Delete(ctx, "ten_1", "actor_a", created.ID, nil); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second Delete err = %v, want ErrNotFound", err)
	}
}

func TestCapacityCapsAndValidation(t *testing.T) {
	svc, fq := newTestService()
	fq.allowSource("ten_1", "actor_a", "room_1", "msg_1")
	ctx := context.Background()

	// Oversized HTML fragment (> 128 KiB) rejected with ErrPayloadTooLarge.
	if _, err := svc.Create(ctx, "ten_1", "actor_a", CreateInput{
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "Too Big",
		HTMLFragment:    strings.Repeat("x", MaxHTMLFragmentBytes+1),
	}); !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("oversized html err = %v, want ErrPayloadTooLarge", err)
	}

	// NUL byte rejected.
	if _, err := svc.Create(ctx, "ten_1", "actor_a", CreateInput{
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "NUL",
		HTMLFragment:    "<div>\x00</div>",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nul html err = %v, want ErrInvalidInput", err)
	}

	// Secret inside summary_json blocked via shared agentpackage secret scanner.
	if _, err := svc.Create(ctx, "ten_1", "actor_a", CreateInput{
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "Leaky",
		HTMLFragment:    "<div>ok</div>",
		Summary: &Summary{
			Headline: "token " + "gh" + "p_" + strings.Repeat("Ab3d9Z", 6),
		},
	}); !errors.Is(err, ErrSensitiveSummary) {
		t.Fatalf("secret summary err = %v, want ErrSensitiveSummary", err)
	}

	// Desktop pin cap enforced at 3.
	pin := true
	var pinnedIDs []string
	for i := 0; i < MaxDesktopPinnedPerOwner; i++ {
		w, err := svc.Create(ctx, "ten_1", "actor_a", CreateInput{
			SourceRoomID:    "room_1",
			SourceMessageID: "msg_1",
			Title:           fmt.Sprintf("Desktop %d", i+1),
			HTMLFragment:    "<div>ok</div>",
			DesktopPinned:   &pin,
		})
		if err != nil {
			t.Fatalf("create desktop %d failed: %v", i, err)
		}
		pinnedIDs = append(pinnedIDs, w.ID)
	}
	if _, err := svc.Create(ctx, "ten_1", "actor_a", CreateInput{
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "Desktop 4",
		HTMLFragment:    "<div>ok</div>",
		DesktopPinned:   &pin,
	}); !errors.Is(err, ErrDesktopPinLimitReached) {
		t.Fatalf("4th desktop pin err = %v, want ErrDesktopPinLimitReached", err)
	}

	// Fill remaining cloud slots up to 20.
	var unpinnedID string
	for i := MaxDesktopPinnedPerOwner; i < MaxWidgetsPerOwner; i++ {
		w, err := svc.Create(ctx, "ten_1", "actor_a", CreateInput{
			SourceRoomID:    "room_1",
			SourceMessageID: "msg_1",
			Title:           fmt.Sprintf("Cloud %d", i+1),
			HTMLFragment:    "<div>ok</div>",
		})
		if err != nil {
			t.Fatalf("create cloud %d failed: %v", i, err)
		}
		unpinnedID = w.ID
	}
	if _, err := svc.Create(ctx, "ten_1", "actor_a", CreateInput{
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "Cloud 21",
		HTMLFragment:    "<div>ok</div>",
	}); !errors.Is(err, ErrWidgetLimitReached) {
		t.Fatalf("21st widget err = %v, want ErrWidgetLimitReached", err)
	}

	// Promoting an unpinned widget while 3 are pinned fails until one unpins.
	if _, err := svc.Update(ctx, "ten_1", "actor_a", unpinnedID, UpdateInput{DesktopPinned: &pin}); !errors.Is(err, ErrDesktopPinLimitReached) {
		t.Fatalf("promote desktop pin err = %v, want ErrDesktopPinLimitReached", err)
	}
	unpin := false
	if _, err := svc.Update(ctx, "ten_1", "actor_a", pinnedIDs[0], UpdateInput{DesktopPinned: &unpin}); err != nil {
		t.Fatalf("unpin failed: %v", err)
	}
	if _, err := svc.Update(ctx, "ten_1", "actor_a", unpinnedID, UpdateInput{DesktopPinned: &pin}); err != nil {
		t.Fatalf("promote after unpin failed: %v", err)
	}
}
