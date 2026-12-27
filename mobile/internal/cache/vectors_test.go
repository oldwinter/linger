package cache_test

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
)

func TestHybridSearchFTS5AndQuantizedVectorsRRF(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "hybrid.sqlite")
	store, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open: %v", err)
	}
	defer store.Close()

	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "builtin"})
	store.SetEmbedder(em.EmbeddingModelID(), func(text string) []float32 {
		v, _ := em.EmbedText(ctx, text)
		return v
	})

	now := time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	if err := store.UpsertDocuments(ctx, []api.Document{
		{ID: "doc_deploy", TenantID: "ten_1", Title: "Production Deployment Rollout Steps", Format: "markdown", CreatedAt: now, UpdatedAt: now},
		{ID: "doc_food", TenantID: "ten_1", Title: "Weekend Grocery Shopping List", Format: "markdown", CreatedAt: now, UpdatedAt: now},
	}); err != nil {
		t.Fatalf("UpsertDocuments: %v", err)
	}
	if err := store.UpsertMemoryEntries(ctx, "ten_1", []api.PersonalMemoryEntryC2{
		{ID: "mem_1", Kind: "daily", Title: "Security Rotation Journal", Summary: "Rotated Companion TLS SPKI pin and verified certificate auth", UpdatedAt: now},
	}); err != nil {
		t.Fatalf("UpsertMemoryEntries: %v", err)
	}
	if err := store.UpsertWikiNodes(ctx, "ten_1", []api.WikiGraphNode{
		{ID: "wiki_1", Title: "Mobile Release Checklist", Category: "Project", Description: "Steps before shipping iOS and Android builds", Body: "Verify rollout plan and publish release notes", Tags: []string{"release", "mobile"}},
	}); err != nil {
		t.Fatalf("UpsertWikiNodes: %v", err)
	}
	pages := cache.RoutinePages{"room_1": {
		{ID: "rt_1", RoomID: "room_1", Name: "Monday Security Audit", Instruction: "Check expiring API keys and tokens every Monday", Enabled: true, UpdatedAt: now},
	}}
	if err := store.SyncRoutines(ctx, "ten_1", pages, pages.Visible()); err != nil {
		t.Fatalf("SyncRoutines: %v", err)
	}

	st, err := store.Stats(ctx)
	if err != nil {
		t.Fatalf("Stats: %v", err)
	}
	if st.Embeddings != 5 || st.MemoryEntries != 1 || st.WikiNodes != 1 || st.Routines != 1 {
		t.Fatalf("unexpected v3 cache stats: %+v", st)
	}

	// 1. Semantic-only query ("ship launch" has zero exact keyword match with "Production Deployment Rollout Steps",
	//    yet shares the release_ops latent concept cluster!).
	qVec, _ := em.EmbedText(ctx, "ship launch checklist")
	hits, err := store.HybridSearch(ctx, "ship launch checklist", qVec, 10)
	if err != nil {
		t.Fatalf("HybridSearch: %v", err)
	}
	foundWiki := false
	foundDeployDoc := false
	for _, h := range hits {
		if h.EntityType == "wiki" && h.EntityID == "wiki_1" {
			foundWiki = true
		}
		if h.EntityType == "document" && h.EntityID == "doc_deploy" {
			foundDeployDoc = true
		}
	}
	if !foundWiki || !foundDeployDoc {
		t.Fatalf("expected hybrid RRF search to surface wiki_1 (hybrid) and doc_deploy (semantic), got %+v", hits)
	}

	// 2. Hybrid match (both FTS5 + Vector) should outrank single-modality hits via RRF!
	qSecVec, _ := em.EmbedText(ctx, "TLS SPKI certificate")
	secHits, err := store.HybridSearch(ctx, "TLS SPKI certificate", qSecVec, 10)
	if err != nil || len(secHits) == 0 {
		t.Fatalf("HybridSearch TLS: %+v (%v)", secHits, err)
	}
	if secHits[0].EntityType != "memory" || secHits[0].EntityID != "mem_1" || secHits[0].MatchMode != "hybrid" {
		t.Fatalf("expected mem_1 ranked #1 as hybrid match, got %+v", secHits[0])
	}

	// 3. Explicit float32 vector blob storage + cosine similarity works alongside int8 blobs.
	if err := store.UpsertEmbedding(ctx, cache.EmbeddingRecord{
		EntityType: "document",
		EntityID:   "doc_fp32",
		Title:      "Float32 Vector Entry",
		Snippet:    "Exact fp32 query match",
		Quant:      cache.QuantFloat32,
		Vector:     qSecVec,
	}); err != nil {
		t.Fatalf("UpsertEmbedding float32: %v", err)
	}
	vecHits, err := store.VectorSearch(ctx, qSecVec, 5)
	if err != nil || len(vecHits) == 0 || vecHits[0].EntityID != "doc_fp32" {
		t.Fatalf("expected float32 exact match ranked #1 in VectorSearch, got %+v (%v)", vecHits, err)
	}

	// 4. Offline list helpers for Memory, Wiki, and Routines work cleanly.
	mems, err := store.ListMemoryEntries(ctx, "ten_1")
	if err != nil || len(mems) != 1 {
		t.Fatalf("ListMemoryEntries: %+v (%v)", mems, err)
	}
	wikis, err := store.ListWikiNodes(ctx, "ten_1")
	if err != nil || len(wikis) != 1 {
		t.Fatalf("ListWikiNodes: %+v (%v)", wikis, err)
	}
	rts, err := store.ListRoutines(ctx)
	if err != nil || len(rts) != 1 {
		t.Fatalf("ListRoutines: %+v (%v)", rts, err)
	}

	// 5. ReindexEmbeddings refreshes vectors cleanly from search_fts.
	reindexed, err := store.ReindexEmbeddings(ctx)
	if err != nil || reindexed < 5 {
		t.Fatalf("ReindexEmbeddings: count=%d err=%v", reindexed, err)
	}
}
