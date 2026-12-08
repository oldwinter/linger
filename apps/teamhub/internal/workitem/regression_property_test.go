package workitem

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

type propTimelineBatchLoader struct {
	commentCalls  int
	activityCalls int
	actorCalls    int

	capturedCommentIDs  []string
	capturedActivityIDs []string
	capturedActorIDs    []string

	comments   map[string]store.WorkItemComment
	activities map[string]store.WorkItemActivity
	actors     map[string]store.Actor
}

func (l *propTimelineBatchLoader) ListCommentsByIDs(_ context.Context, _ string, ids []string) ([]store.WorkItemComment, error) {
	l.commentCalls++
	l.capturedCommentIDs = slices.Clone(ids)
	out := make([]store.WorkItemComment, 0, len(ids))
	for _, id := range ids {
		if rec, ok := l.comments[id]; ok {
			out = append(out, rec)
		}
	}
	return out, nil
}

func (l *propTimelineBatchLoader) ListActivitiesByIDs(_ context.Context, _ string, ids []string) ([]store.WorkItemActivity, error) {
	l.activityCalls++
	l.capturedActivityIDs = slices.Clone(ids)
	out := make([]store.WorkItemActivity, 0, len(ids))
	for _, id := range ids {
		if rec, ok := l.activities[id]; ok {
			out = append(out, rec)
		}
	}
	return out, nil
}

func (l *propTimelineBatchLoader) ListActorsByIDs(_ context.Context, _ string, actorIDs []string) ([]store.Actor, error) {
	l.actorCalls++
	l.capturedActorIDs = slices.Clone(actorIDs)
	out := make([]store.Actor, 0, len(actorIDs))
	for _, id := range actorIDs {
		if actor, ok := l.actors[id]; ok {
			out = append(out, actor)
		}
	}
	return out, nil
}

// Regression commits: cc1ab2a01
func TestPropertyAssembleTimelineEntriesOrderDedupeAndFailClosed(t *testing.T) {
	t.Parallel()

	baseNow := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)

	t.Run("preserves exact order, sorts and deduplicates actor IDs, skips empty loaders, and never returns nil Segments", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			actorPoolSize := rapid.IntRange(1, 8).Draw(t, "actorPoolSize")
			actorPool := make([]string, actorPoolSize)
			actors := make(map[string]store.Actor, actorPoolSize)
			for i := range actorPoolSize {
				id := fmt.Sprintf("%s_actor_%02d", rapid.StringMatching(`[a-z]{2}`).Draw(t, "actorPrefix"), i)
				actorPool[i] = id
				actors[id] = store.Actor{
					ID:          id,
					TenantID:    "tenant_prop",
					Kind:        "human",
					DisplayName: "Actor " + id,
				}
			}

			nRefs := rapid.IntRange(0, 35).Draw(t, "nRefs")
			refs := make([]store.ListWorkItemTimelineRefsRow, nRefs)
			comments := make(map[string]store.WorkItemComment)
			activities := make(map[string]store.WorkItemActivity)
			referencedActors := make(map[string]struct{})
			numComments := 0
			numActivities := 0

			for i := range nRefs {
				ts := pgtype.Timestamptz{Time: baseNow.Add(time.Duration(i) * time.Second), Valid: true}
				actorID := rapid.SampledFrom(actorPool).Draw(t, "actorID")
				referencedActors[actorID] = struct{}{}

				if rapid.Bool().Draw(t, "isComment") {
					id := fmt.Sprintf("c_%03d", i)
					var segBytes []byte
					switch rapid.IntRange(0, 2).Draw(t, "segKind") {
					case 0:
						segBytes = []byte("null")
					case 1:
						segBytes = []byte("[]")
					default:
						segBytes, _ = json.Marshal([]CommentSegment{{Type: "text", Content: fmt.Sprintf("msg %d", i)}})
					}
					comments[id] = store.WorkItemComment{
						ID:            id,
						TenantID:      "tenant_prop",
						WorkItemID:    "wi_prop",
						AuthorActorID: actorID,
						Body:          fmt.Sprintf("body %d", i),
						Segments:      segBytes,
						Version:       1,
						CreatedAt:     ts,
						UpdatedAt:     ts,
					}
					refs[i] = store.ListWorkItemTimelineRefsRow{EntryType: "comment", EntryID: id, OccurredAt: ts}
					numComments++
				} else {
					id := fmt.Sprintf("a_%03d", i)
					activities[id] = store.WorkItemActivity{
						ID:         id,
						TenantID:   "tenant_prop",
						WorkItemID: "wi_prop",
						Kind:       "state_changed",
						ActorID:    actorID,
						Details:    []byte(`{"ok":true}`),
						OccurredAt: ts,
					}
					refs[i] = store.ListWorkItemTimelineRefsRow{EntryType: "activity", EntryID: id, OccurredAt: ts}
					numActivities++
				}
			}

			loader := &propTimelineBatchLoader{
				comments:   comments,
				activities: activities,
				actors:     actors,
			}

			entries, err := assembleTimelineEntries(context.Background(), loader, "tenant_prop", "wi_prop", refs)
			if err != nil {
				t.Fatalf("assembleTimelineEntries unexpected error: %v", err)
			}
			if len(entries) != len(refs) {
				t.Fatalf("len(entries)=%d, want %d", len(entries), len(refs))
			}

			// Loader call counts must skip empty ID sets and batch non-empty sets into 1 call.
			wantCommentCalls := 0
			if numComments > 0 {
				wantCommentCalls = 1
			}
			wantActivityCalls := 0
			if numActivities > 0 {
				wantActivityCalls = 1
			}
			wantActorCalls := 0
			if len(referencedActors) > 0 {
				wantActorCalls = 1
			}
			if loader.commentCalls != wantCommentCalls || loader.activityCalls != wantActivityCalls || loader.actorCalls != wantActorCalls {
				t.Fatalf("loader calls = (comment:%d activity:%d actor:%d), want (%d,%d,%d)",
					loader.commentCalls, loader.activityCalls, loader.actorCalls,
					wantCommentCalls, wantActivityCalls, wantActorCalls)
			}

			// ListActorsByIDs must receive strictly sorted, deduplicated actor IDs matching exact referenced set.
			if wantActorCalls == 1 {
				if len(loader.capturedActorIDs) != len(referencedActors) {
					t.Fatalf("capturedActorIDs len=%d, want %d (%v)", len(loader.capturedActorIDs), len(referencedActors), loader.capturedActorIDs)
				}
				for i, id := range loader.capturedActorIDs {
					if _, ok := referencedActors[id]; !ok {
						t.Fatalf("unexpected actor ID %q passed to ListActorsByIDs", id)
					}
					if i > 0 && !(loader.capturedActorIDs[i-1] < id) {
						t.Fatalf("actorIDs not strictly sorted/deduplicated: %v", loader.capturedActorIDs)
					}
				}
			}

			// Exact order, entry types, IDs, actor attribution, and non-nil comment Segments.
			for i, ref := range refs {
				entry := entries[i]
				if entry.Type != ref.EntryType {
					t.Fatalf("entry[%d].Type = %q, want %q", i, entry.Type, ref.EntryType)
				}
				if ref.EntryType == "comment" {
					if entry.Comment == nil || entry.Activity != nil {
						t.Fatalf("entry[%d] comment pointer mismatch: %+v", i, entry)
					}
					if entry.Comment.ID != ref.EntryID {
						t.Fatalf("entry[%d].Comment.ID = %q, want %q", i, entry.Comment.ID, ref.EntryID)
					}
					if entry.Comment.Segments == nil {
						t.Fatalf("entry[%d].Comment.Segments is nil (must be non-nil even for JSON null)", i)
					}
					if entry.Comment.Author.ID != comments[ref.EntryID].AuthorActorID {
						t.Fatalf("entry[%d].Comment.Author.ID = %q, want %q", i, entry.Comment.Author.ID, comments[ref.EntryID].AuthorActorID)
					}
				} else {
					if entry.Activity == nil || entry.Comment != nil {
						t.Fatalf("entry[%d] activity pointer mismatch: %+v", i, entry)
					}
					if entry.Activity.ID != ref.EntryID {
						t.Fatalf("entry[%d].Activity.ID = %q, want %q", i, entry.Activity.ID, ref.EntryID)
					}
					if entry.Activity.Actor.ID != activities[ref.EntryID].ActorID {
						t.Fatalf("entry[%d].Activity.Actor.ID = %q, want %q", i, entry.Activity.Actor.ID, activities[ref.EntryID].ActorID)
					}
				}
			}
		})
	})

	t.Run("fails closed on unknown entry type, missing comment/activity, or missing actor", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			ts := pgtype.Timestamptz{Time: baseNow, Valid: true}
			faultKind := rapid.IntRange(0, 3).Draw(t, "faultKind")

			switch faultKind {
			case 0:
				// Unknown entry type must fail immediately without invoking any loader.
				badType := rapid.StringN(0, 20, 20).Filter(func(s string) bool {
					return s != "comment" && s != "activity"
				}).Draw(t, "badEntryType")
				loader := &propTimelineBatchLoader{
					comments:   map[string]store.WorkItemComment{},
					activities: map[string]store.WorkItemActivity{},
					actors:     map[string]store.Actor{},
				}
				refs := []store.ListWorkItemTimelineRefsRow{
					{EntryType: "comment", EntryID: "c_1", OccurredAt: ts},
					{EntryType: badType, EntryID: "x_1", OccurredAt: ts},
				}
				if _, err := assembleTimelineEntries(context.Background(), loader, "ten_1", "wi_1", refs); err == nil {
					t.Fatalf("expected error for unknown EntryType %q", badType)
				}
				if loader.commentCalls != 0 || loader.activityCalls != 0 || loader.actorCalls != 0 {
					t.Fatalf("loaders called despite unknown EntryType %q", badType)
				}
			case 1:
				// Missing comment record must return pgx.ErrNoRows.
				loader := &propTimelineBatchLoader{
					comments:   map[string]store.WorkItemComment{},
					activities: map[string]store.WorkItemActivity{},
					actors:     map[string]store.Actor{"act_1": {ID: "act_1", TenantID: "ten_1", Kind: "human"}},
				}
				refs := []store.ListWorkItemTimelineRefsRow{
					{EntryType: "comment", EntryID: "missing_comment", OccurredAt: ts},
				}
				if _, err := assembleTimelineEntries(context.Background(), loader, "ten_1", "wi_1", refs); !errors.Is(err, pgx.ErrNoRows) {
					t.Fatalf("missing comment err = %v, want pgx.ErrNoRows", err)
				}
			case 2:
				// Missing activity record must return pgx.ErrNoRows.
				loader := &propTimelineBatchLoader{
					comments:   map[string]store.WorkItemComment{},
					activities: map[string]store.WorkItemActivity{},
					actors:     map[string]store.Actor{"act_1": {ID: "act_1", TenantID: "ten_1", Kind: "human"}},
				}
				refs := []store.ListWorkItemTimelineRefsRow{
					{EntryType: "activity", EntryID: "missing_activity", OccurredAt: ts},
				}
				if _, err := assembleTimelineEntries(context.Background(), loader, "ten_1", "wi_1", refs); !errors.Is(err, pgx.ErrNoRows) {
					t.Fatalf("missing activity err = %v, want pgx.ErrNoRows", err)
				}
			case 3:
				// Missing actor record must return an error.
				loader := &propTimelineBatchLoader{
					comments: map[string]store.WorkItemComment{
						"c_1": {
							ID: "c_1", TenantID: "ten_1", WorkItemID: "wi_1",
							AuthorActorID: "missing_actor", Segments: []byte("[]"),
							CreatedAt: ts, UpdatedAt: ts,
						},
					},
					activities: map[string]store.WorkItemActivity{},
					actors:     map[string]store.Actor{},
				}
				refs := []store.ListWorkItemTimelineRefsRow{
					{EntryType: "comment", EntryID: "c_1", OccurredAt: ts},
				}
				if _, err := assembleTimelineEntries(context.Background(), loader, "ten_1", "wi_1", refs); err == nil {
					t.Fatal("expected error for missing actor")
				}
			}
		})
	})

	t.Run("commentValue always returns non-nil Segments for valid JSON and fails on invalid JSON", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			author := Actor{ID: "actor_1", Kind: "human", DisplayName: "Alice"}
			var rawSegs []byte
			wantLen := 0
			wantErr := false
			switch rapid.IntRange(0, 3).Draw(t, "jsonKind") {
			case 0:
				rawSegs = []byte("null")
			case 1:
				rawSegs = []byte("[]")
			case 2:
				k := rapid.IntRange(1, 5).Draw(t, "kSegs")
				segs := make([]CommentSegment, k)
				for i := range k {
					segs[i] = CommentSegment{Type: "text", Content: fmt.Sprintf("seg_%d", i)}
				}
				rawSegs, _ = json.Marshal(segs)
				wantLen = k
			default:
				rawSegs = []byte("{not-an-array}")
				wantErr = true
			}

			got, err := commentValue(store.WorkItemComment{
				ID:       "c_prop",
				Segments: rawSegs,
			}, author)
			if wantErr {
				if err == nil {
					t.Fatalf("commentValue(%s) = nil err, want JSON error", string(rawSegs))
				}
				return
			}
			if err != nil {
				t.Fatalf("commentValue(%s) unexpected err = %v", string(rawSegs), err)
			}
			if got.Segments == nil {
				t.Fatalf("commentValue(%s) returned nil Segments", string(rawSegs))
			}
			if len(got.Segments) != wantLen {
				t.Fatalf("len(Segments)=%d, want %d", len(got.Segments), wantLen)
			}
		})
	})
}
