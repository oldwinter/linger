package cache

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestReindexEmbeddingsGuardsStaleMessageAndRoomOverwrites(t *testing.T) {
	t.Parallel()

	backends := []struct {
		name string
		open func(t *testing.T, ctx context.Context) *Store
	}{
		{
			name: "sqlite",
			open: func(t *testing.T, ctx context.Context) *Store {
				t.Helper()
				st, err := Open(ctx, filepath.Join(t.TempDir(), "reindex_r9.sqlite"))
				if err != nil {
					t.Fatalf("cache.Open: %v", err)
				}
				t.Cleanup(func() { _ = st.Close() })
				return st
			},
		},
		{
			name: "memoryDB",
			open: func(t *testing.T, ctx context.Context) *Store {
				t.Helper()
				db, err := builtinDefaultOpener(ctx, ":memory:", 0)
				if err != nil {
					t.Fatalf("builtinDefaultOpener: %v", err)
				}
				st, err := OpenWith(ctx, ":memory:", func(context.Context, string, time.Duration) (DB, error) {
					return db, nil
				})
				if err != nil {
					t.Fatalf("OpenWith memoryDB: %v", err)
				}
				t.Cleanup(func() { _ = st.Close() })
				return st
			},
		},
	}

	for _, tc := range backends {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()

			store := tc.open(t, ctx)
			now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
			oldDesc := "old room description alpha"
			newDesc := "fresh room description beta"
			seq1, seq2, seq3 := int64(1), int64(2), int64(3)

			// Seed room_1, msg_stale, msg_deleted, and msg_keep WITHOUT embeddings first.
			if err := store.UpsertRoomsWithoutEmbedding(ctx, []api.RoomListItem{
				{ID: "room_1", TenantID: "ten_1", Name: "Old Room Alpha", Description: &oldDesc, Kind: "group", UpdatedAt: now},
			}); err != nil {
				t.Fatalf("UpsertRoomsWithoutEmbedding initial: %v", err)
			}
			if err := store.UpsertMessagesWithoutEmbedding(ctx, []api.Message{
				{ID: "msg_stale", RoomID: "room_1", RoomSeq: &seq1, Author: api.ActorRef{ID: "u1", DisplayName: "Alice"}, RawMessage: "old_secret_alpha", CreatedAt: now},
				{ID: "msg_deleted", RoomID: "room_1", RoomSeq: &seq2, Author: api.ActorRef{ID: "u1", DisplayName: "Alice"}, RawMessage: "deleted_secret_gamma", CreatedAt: now.Add(time.Second)},
				{ID: "msg_keep", RoomID: "room_1", RoomSeq: &seq3, Author: api.ActorRef{ID: "u2", DisplayName: "Bob"}, RawMessage: "untouched_keep_delta", CreatedAt: now.Add(2 * time.Second)},
			}); err != nil {
				t.Fatalf("UpsertMessagesWithoutEmbedding initial: %v", err)
			}

			// Attach embedder that pauses ReindexEmbeddings AFTER it has read the
			// old FTS rows so we can land Step-1 updates (with Step-2 embed canceled)
			// and deletes before ReindexEmbeddings commits its write tx.
			embedPaused := make(chan struct{})
			releaseEmbed := make(chan struct{})
			freeEmbed := sync.OnceFunc(func() { close(releaseEmbed) })
			t.Cleanup(freeEmbed)
			var pauseOnce sync.Once
			vec := []float32{1, 0, 0, 0}
			store.SetEmbedder("r9-test-embed", func(text string) []float32 {
				pauseOnce.Do(func() {
					close(embedPaused)
					<-releaseEmbed
				})
				return vec
			})

			type reindexResult struct {
				written int
				err     error
			}
			done := make(chan reindexResult, 1)
			go func() {
				n, rErr := store.ReindexEmbeddings(ctx)
				done <- reindexResult{written: n, err: rErr}
			}()

			select {
			case <-embedPaused:
			case res := <-done:
				t.Fatalf("ReindexEmbeddings exited before embed barrier: written=%d err=%v", res.written, res.err)
			case <-ctx.Done():
				t.Fatal("timed out waiting for ReindexEmbeddings embed barrier")
			}

			// Land newer Step-1 room title update, Step-1 message body update (Step 2
			// embed skipped/canceled), and delete msg_deleted while ReindexEmbeddings is paused.
			if err := store.UpsertRoomsWithoutEmbedding(ctx, []api.RoomListItem{
				{ID: "room_1", TenantID: "ten_1", Name: "Fresh Room Beta", Description: &newDesc, Kind: "group", UpdatedAt: now.Add(5 * time.Second)},
			}); err != nil {
				t.Fatalf("UpsertRoomsWithoutEmbedding update: %v", err)
			}
			if err := store.UpsertMessagesWithoutEmbedding(ctx, []api.Message{
				{ID: "msg_stale", RoomID: "room_1", RoomSeq: &seq1, Author: api.ActorRef{ID: "u1", DisplayName: "Alice"}, RawMessage: "fresh_body_beta", CreatedAt: now},
			}); err != nil {
				t.Fatalf("UpsertMessagesWithoutEmbedding update: %v", err)
			}
			if err := store.DeleteMessages(ctx, "room_1", []string{"msg_deleted"}); err != nil {
				t.Fatalf("DeleteMessages: %v", err)
			}

			freeEmbed()
			res := <-done
			if res.err != nil {
				t.Fatalf("ReindexEmbeddings failed: %v", res.err)
			}
			if res.written != 1 {
				t.Fatalf("F4a regression (%s): expected only 1 untouched row (msg_keep) written, got written=%d", tc.name, res.written)
			}

			hits, err := store.VectorSearch(ctx, vec, 20)
			if err != nil {
				t.Fatalf("VectorSearch: %v", err)
			}
			foundKeep := false
			for _, h := range hits {
				if h.EntityID == "msg_keep" && h.EntityType == "message" {
					foundKeep = true
					continue
				}
				if h.EntityID == "msg_stale" || h.EntityID == "room_1" || h.EntityID == "msg_deleted" ||
					strings.Contains(h.Snippet, "old_secret_alpha") ||
					strings.Contains(h.Title, "Old Room Alpha") ||
					strings.Contains(h.Snippet, "deleted_secret_gamma") {
					t.Fatalf("F4a regression (%s): ReindexEmbeddings restored stale/deleted vector hit: %+v", tc.name, h)
				}
			}
			if !foundKeep {
				t.Fatalf("F4a regression (%s): expected untouched msg_keep to be indexed, got hits=%+v", tc.name, hits)
			}
		})
	}
}

func TestScrubRetractedRoomDataInvalidatesStaleRoomVectorOnRename(t *testing.T) {
	t.Parallel()

	backends := []struct {
		name string
		open func(t *testing.T, ctx context.Context) *Store
	}{
		{
			name: "sqlite",
			open: func(t *testing.T, ctx context.Context) *Store {
				t.Helper()
				st, err := Open(ctx, filepath.Join(t.TempDir(), "rename_vec_r2.sqlite"))
				if err != nil {
					t.Fatalf("cache.Open: %v", err)
				}
				t.Cleanup(func() { _ = st.Close() })
				return st
			},
		},
		{
			name: "memoryDB",
			open: func(t *testing.T, ctx context.Context) *Store {
				t.Helper()
				db, err := builtinDefaultOpener(ctx, ":memory:", 0)
				if err != nil {
					t.Fatalf("builtinDefaultOpener: %v", err)
				}
				st, err := OpenWith(ctx, ":memory:", func(context.Context, string, time.Duration) (DB, error) {
					return db, nil
				})
				if err != nil {
					t.Fatalf("OpenWith memoryDB: %v", err)
				}
				t.Cleanup(func() { _ = st.Close() })
				return st
			},
		},
	}

	for _, tc := range backends {
		for _, mutateDesc := range []bool{false, true} {
			mode := "rename-title"
			if mutateDesc {
				mode = "edit-description"
			}
			t.Run(tc.name+"/"+mode, func(t *testing.T) {
				t.Parallel()
				ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
				defer cancel()

				store := tc.open(t, ctx)
				now := time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
				oldDesc := "old room description alpha"
				newDesc := "new room description beta"
				seq1 := int64(1)
				vec := []float32{1, 0, 0, 0}

				// Embed the old room title/description into entity_embeddings.
				store.SetEmbedder("r2-f9-embed", func(text string) []float32 {
					return vec
				})
				initialRoom := api.RoomListItem{
					ID:          "room_1",
					TenantID:    "ten_1",
					Name:        "Old Room Title Alpha",
					Description: &oldDesc,
					Kind:        "group",
					UpdatedAt:   now,
				}
				if err := store.UpsertRooms(ctx, []api.RoomListItem{initialRoom}); err != nil {
					t.Fatalf("UpsertRooms initial: %v", err)
				}
				if err := store.UpsertMessages(ctx, []api.Message{
					{
						ID:         "msg_1",
						RoomID:     "room_1",
						RoomSeq:    &seq1,
						Author:     api.ActorRef{ID: "u1", DisplayName: "Alice"},
						RawMessage: "retract target body",
						CreatedAt:  now,
					},
				}); err != nil {
					t.Fatalf("UpsertMessages initial: %v", err)
				}

				hitsBefore, err := store.VectorSearch(ctx, vec, 10)
				if err != nil {
					t.Fatalf("VectorSearch before: %v", err)
				}
				foundRoomBefore := false
				for _, h := range hitsBefore {
					if h.EntityType == "room" && h.EntityID == "room_1" {
						foundRoomBefore = true
						break
					}
				}
				if !foundRoomBefore {
					t.Fatalf("expected room_1 vector indexed before scrub, got %+v", hitsBefore)
				}

				// Simulate embedder returning no vector for the updated room metadata.
				store.SetEmbedder("r2-f9-embed", func(text string) []float32 {
					return nil
				})
				updatedRoom := initialRoom
				updatedRoom.UpdatedAt = now.Add(5 * time.Second)
				if mutateDesc {
					updatedRoom.Description = &newDesc
				} else {
					updatedRoom.Name = "New Room Title Beta"
				}

				// Retraction persists the RAM room rename BEFORE ordinary UpsertRoomsWithoutEmbedding runs.
				if _, err := store.ScrubRetractedRoomDataWithoutEmbedding(ctx, "room_1", []string{"msg_1"}, &updatedRoom); err != nil {
					t.Fatalf("ScrubRetractedRoomDataWithoutEmbedding: %v", err)
				}

				// Ordinary Step-1 room upsert sees the room already updated in SQLite,
				// and Step-2 embedder returns no vector.
				if err := store.UpsertRoomsWithoutEmbedding(ctx, []api.RoomListItem{updatedRoom}); err != nil {
					t.Fatalf("UpsertRoomsWithoutEmbedding: %v", err)
				}
				if recs := store.ComputeRoomEmbeddings([]api.RoomListItem{updatedRoom}); len(recs) != 0 {
					t.Fatalf("expected no new room embeddings when embedder returns nil, got %+v", recs)
				}

				rooms, err := store.ListRooms(ctx, "ten_1")
				if err != nil || len(rooms) != 1 {
					t.Fatalf("ListRooms: rooms=%+v err=%v", rooms, err)
				}
				if mutateDesc {
					if rooms[0].Description == nil || *rooms[0].Description != newDesc {
						t.Fatalf("expected updated room description %q, got %+v", newDesc, rooms[0].Description)
					}
				} else if rooms[0].Name != "New Room Title Beta" {
					t.Fatalf("expected updated room title %q, got %q", "New Room Title Beta", rooms[0].Name)
				}

				hitsAfter, err := store.VectorSearch(ctx, vec, 10)
				if err != nil {
					t.Fatalf("VectorSearch after: %v", err)
				}
				for _, h := range hitsAfter {
					if h.EntityType == "room" && h.EntityID == "room_1" {
						t.Fatalf("F9 regression (%s/%s): stale room vector survived rename during ScrubRetractedRoomData: %+v", tc.name, mode, h)
					}
				}
			})
		}
	}
}
