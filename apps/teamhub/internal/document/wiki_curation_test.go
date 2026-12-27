package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestNormalizeWikiPageKey(t *testing.T) {
	valid := map[string]string{
		"projects/lingerx":           "projects/lingerx",
		"/projects/lingerx.md":       "projects/lingerx",
		"projects/lingerx.md/":       "projects/lingerx",
		"projects/lingerx/index":     "projects/lingerx",
		"projects/lingerx/index/":    "projects/lingerx",
		"projects/lingerx/index.md":  "projects/lingerx",
		"projects/lingerx/index.md/": "projects/lingerx",
		"  topics/memory-graph.MD ":  "topics/memory-graph",
		"Projects/LingerX":           "projects/lingerx",
		"/Projects/LingerX.MD/":      "projects/lingerx",
		"sessions/2026-10-20/s1.md":  "sessions/2026-10-20/s1",
	}
	for input, want := range valid {
		got, err := NormalizeWikiPageKey(input)
		if err != nil || got != want {
			t.Fatalf("NormalizeWikiPageKey(%q) = (%q, %v), want (%q, nil)", input, got, err, want)
		}
	}
	invalid := []string{
		"",
		"   ",
		"/",
		"///",
		".md",
		"/.md",
		"///.md",
		"/.md/",
		"projects/.md",
		"projects//lingerx",
		"../secret",
		"projects/../secret",
		"projects\\lingerx",
		"projects/\x00foo",
		"projects/./foo",
	}
	for _, input := range invalid {
		if got, err := NormalizeWikiPageKey(input); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("NormalizeWikiPageKey(%q) = (%q, %v), want ErrInvalidInput", input, got, err)
		}
	}
}

func TestHTTPWikiCandidateGeneratorStreamsAnnotationsWhenPresent(t *testing.T) {
	markdown := []byte("# Index\n")
	digest := sha256.Sum256(markdown)
	var received map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if err := json.NewDecoder(request.Body).Decode(&received); err != nil {
			t.Errorf("decode request: %v", err)
		}
		writer.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(writer).Encode(map[string]any{
			"wiki_refresh_id": "refresh-anno",
			"pages": []map[string]any{{
				"page_key": "index.md", "markdown_content": markdown,
				"markdown_sha256": hex.EncodeToString(digest[:]),
			}},
			"unsettled_sources": []map[string]any{},
			"deferred_sources":  []map[string]any{},
		})
	}))
	defer server.Close()

	generator, err := NewHTTPWikiCandidateGenerator(server.URL, "candidate-token", server.Client())
	if err != nil {
		t.Fatal(err)
	}
	sourceHash := sha256.Sum256([]byte("source"))
	request := WikiCandidateGenerationRequest{
		RefreshID: "refresh-anno", TenantID: "tenant-a",
		GeneratorAgentActorID: "agent-a", Mode: "initialize",
		Changes: WikiCandidateSourceChanges{Added: []WikiCandidateSource{{
			DocumentID: "document-a", DocumentVersionID: "version-a",
			Filename: "source.md", SizeBytes: 6,
			SHA256: hex.EncodeToString(sourceHash[:]), Content: []byte("source"),
		}}},
		Annotations: []WikiCandidateAnnotation{
			{
				ID:            "wanno_1",
				PageKey:       "projects/lingerx",
				Kind:          WikiAnnotationPinnedFact,
				TargetSection: "Overview",
				Content:       "Primary target is macOS Apple Silicon 24GB.",
			},
			{
				ID:      "wanno_2",
				PageKey: "topics/legacy",
				Kind:    WikiAnnotationArchiveExclude,
				Content: "Retired topic.",
			},
		},
	}

	if _, err := generator.GenerateWikiCandidates(context.Background(), request); err != nil {
		t.Fatalf("GenerateWikiCandidates: %v", err)
	}
	rawAnnotations, ok := received["annotations"].([]any)
	if !ok || len(rawAnnotations) != 2 {
		t.Fatalf("annotations=%v, want 2 items", received["annotations"])
	}
	first, _ := rawAnnotations[0].(map[string]any)
	if first["id"] != "wanno_1" || first["kind"] != "pinned_fact" || first["target_section"] != "Overview" {
		t.Fatalf("first annotation=%v", first)
	}
	second, _ := rawAnnotations[1].(map[string]any)
	if _, hasSection := second["target_section"]; hasSection {
		t.Fatalf("empty target_section should be omitted, got %v", second)
	}
}

func TestValidateWikiCandidateGenerationRequestRejectsInvalidAnnotation(t *testing.T) {
	sourceHash := sha256.Sum256([]byte("source"))
	base := WikiCandidateGenerationRequest{
		RefreshID: "refresh-a", TenantID: "tenant-a",
		GeneratorAgentActorID: "agent-a", Mode: "initialize",
		Changes: WikiCandidateSourceChanges{Added: []WikiCandidateSource{{
			DocumentID: "document-a", DocumentVersionID: "version-a",
			Filename: "source.md", SizeBytes: 6,
			SHA256: hex.EncodeToString(sourceHash[:]), Content: []byte("source"),
		}}},
		Annotations: []WikiCandidateAnnotation{{
			ID:      "wanno_1",
			PageKey: "../escape",
			Kind:    WikiAnnotationPinnedFact,
			Content: "Invalid page key",
		}},
	}
	if err := validateWikiCandidateGenerationRequest(base); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("err=%v, want ErrInvalidInput", err)
	}
}

func TestNormalizeUpdateWikiPageAnnotationInput(t *testing.T) {
	t.Parallel()

	strPtr := func(s string) *string { return &s }
	kindPtr := func(k WikiPageAnnotationKind) *WikiPageAnnotationKind { return &k }

	// Valid inputs are trimmed cleanly.
	normalized, err := NormalizeUpdateWikiPageAnnotationInput(UpdateWikiPageAnnotationInput{
		Kind:                 kindPtr(WikiAnnotationCorrection),
		TargetSection:        strPtr("  Architecture  "),
		Content:              strPtr("  Keep thin facade.\n\tNo DB queries in app.  "),
		ExpectedStateVersion: "wannov1:abc",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if normalized.Kind == nil || *normalized.Kind != WikiAnnotationCorrection ||
		normalized.TargetSection == nil || *normalized.TargetSection != "Architecture" ||
		normalized.Content == nil || *normalized.Content != "Keep thin facade.\n\tNo DB queries in app." ||
		normalized.ExpectedStateVersion != "wannov1:abc" {
		t.Fatalf("unexpected normalized output: %+v", normalized)
	}

	// Clearing target_section with whitespace normalizes to "".
	cleared, err := NormalizeUpdateWikiPageAnnotationInput(UpdateWikiPageAnnotationInput{
		TargetSection: strPtr("   "),
	})
	if err != nil || cleared.TargetSection == nil || *cleared.TargetSection != "" {
		t.Fatalf("expected cleared target_section, got (%+v, %v)", cleared, err)
	}

	invalidCases := []struct {
		name  string
		input UpdateWikiPageAnnotationInput
	}{
		{"empty_fields", UpdateWikiPageAnnotationInput{}},
		{"invalid_kind", UpdateWikiPageAnnotationInput{Kind: kindPtr(WikiPageAnnotationKind("bogus"))}},
		{"whitespace_content", UpdateWikiPageAnnotationInput{Content: strPtr("   \n\t  ")}},
		{"nul_in_content", UpdateWikiPageAnnotationInput{Content: strPtr("bad\x00value")}},
		{"bell_in_content", UpdateWikiPageAnnotationInput{Content: strPtr("bad\x07value")}},
		{"del_in_content", UpdateWikiPageAnnotationInput{Content: strPtr("bad\x7fvalue")}},
		{"overlong_content", UpdateWikiPageAnnotationInput{Content: strPtr(strings.Repeat("x", MaxWikiAnnotationContentRunes+1))}},
		{"newline_in_target_section", UpdateWikiPageAnnotationInput{TargetSection: strPtr("Line1\nLine2")}},
		{"tab_in_target_section", UpdateWikiPageAnnotationInput{TargetSection: strPtr("Sec\tSub")}},
		{"nul_in_target_section", UpdateWikiPageAnnotationInput{TargetSection: strPtr("Sec\x00Sub")}},
		{"overlong_target_section", UpdateWikiPageAnnotationInput{TargetSection: strPtr(strings.Repeat("s", MaxWikiAnnotationTargetSectionRunes+1))}},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := NormalizeUpdateWikiPageAnnotationInput(tc.input); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("%s: err=%v want ErrInvalidInput", tc.name, err)
			}
		})
	}
}

type wikiAnnotationFakeRow struct {
	values []any
	err    error
}

func (r wikiAnnotationFakeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	if len(dest) != len(r.values) {
		return fmt.Errorf("wikiAnnotationFakeRow: got %d dests for %d values", len(dest), len(r.values))
	}
	for i, val := range r.values {
		if val != nil {
			reflect.ValueOf(dest[i]).Elem().Set(reflect.ValueOf(val))
		}
	}
	return nil
}

type wikiAnnotationFakeTx struct {
	pgx.Tx
	mu           sync.Mutex
	rowLock      sync.Mutex
	actor        store.Actor
	row          store.WikiPageAnnotation
	forUpdateHit bool
	updateWrites int
	onForUpdate  func(tx *wikiAnnotationFakeTx)
}

func newWikiAnnotationFakeTx() *wikiAnnotationFakeTx {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	return &wikiAnnotationFakeTx{
		actor: store.Actor{
			ID:          "actor_sponsor_1",
			TenantID:    "tenant_1",
			Kind:        "human",
			DisplayName: "Alice",
			AccountID:   pgtype.Text{String: "account_sponsor_1", Valid: true},
			CreatedAt:   pgtype.Timestamptz{Time: now, Valid: true},
		},
		row: store.WikiPageAnnotation{
			ID:               "wanno_1",
			TenantID:         "tenant_1",
			OwnerActorID:     "actor_sponsor_1",
			PageKey:          "projects/lingerx",
			Kind:             string(WikiAnnotationPinnedFact),
			TargetSection:    "Architecture",
			Content:          "Use Thin Agent API Facade.",
			CreatedByActorID: "actor_sponsor_1",
			CreatedAt:        pgtype.Timestamptz{Time: now, Valid: true},
			UpdatedAt:        pgtype.Timestamptz{Time: now, Valid: true},
		},
	}
}

func (tx *wikiAnnotationFakeTx) annotationRowValues(r store.WikiPageAnnotation) []any {
	return []any{
		r.ID,
		r.TenantID,
		r.OwnerActorID,
		r.PageKey,
		r.Kind,
		r.TargetSection,
		r.Content,
		r.CreatedByActorID,
		r.CreatedAt,
		r.UpdatedAt,
	}
}

func (tx *wikiAnnotationFakeTx) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "-- name: GetHumanActor "):
		tx.mu.Lock()
		defer tx.mu.Unlock()
		return wikiAnnotationFakeRow{values: []any{
			tx.actor.ID,
			tx.actor.TenantID,
			tx.actor.Kind,
			tx.actor.DisplayName,
			tx.actor.AccountID,
			tx.actor.Handle,
			tx.actor.CreatedAt,
		}}
	case strings.Contains(sql, "FROM wiki_page_annotations") && strings.Contains(sql, "FOR UPDATE"):
		tx.mu.Lock()
		tx.forUpdateHit = true
		hook := tx.onForUpdate
		tx.mu.Unlock()
		if hook != nil {
			hook(tx)
		}
		tx.mu.Lock()
		defer tx.mu.Unlock()
		if args[0].(string) != tx.row.ID || args[1].(string) != tx.row.TenantID || args[2].(string) != tx.row.OwnerActorID {
			return wikiAnnotationFakeRow{err: pgx.ErrNoRows}
		}
		return wikiAnnotationFakeRow{values: tx.annotationRowValues(tx.row)}
	case strings.Contains(sql, "-- name: UpdateWikiPageAnnotation "):
		tx.mu.Lock()
		defer tx.mu.Unlock()
		tx.updateWrites++
		tx.row.Kind = args[0].(string)
		tx.row.TargetSection = args[1].(string)
		tx.row.Content = args[2].(string)
		tx.row.UpdatedAt = pgtype.Timestamptz{Time: tx.row.UpdatedAt.Time.Add(time.Minute), Valid: true}
		return wikiAnnotationFakeRow{values: tx.annotationRowValues(tx.row)}
	default:
		return wikiAnnotationFakeRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

func TestUpdateWikiPageAnnotationAtomicInTxTOCTOU(t *testing.T) {
	t.Parallel()

	strPtr := func(s string) *string { return &s }

	t.Run("matching_version_updates_atomically_under_for_update", func(t *testing.T) {
		t.Parallel()
		tx := newWikiAnnotationFakeTx()
		ver := WikiAnnotationStateVersion(wikiPageAnnotationFromStore(tx.row))

		input, err := NormalizeUpdateWikiPageAnnotationInput(UpdateWikiPageAnnotationInput{
			Content:              strPtr("  Updated invariant  "),
			ExpectedStateVersion: ver,
		})
		if err != nil {
			t.Fatalf("normalize: %v", err)
		}
		updated, err := updateWikiPageAnnotationInTx(context.Background(), tx, "account_sponsor_1", "tenant_1", "wanno_1", input)
		if err != nil {
			t.Fatalf("update err=%v", err)
		}
		if !tx.forUpdateHit || tx.updateWrites != 1 || updated.Content != "Updated invariant" {
			t.Fatalf("unexpected state: forUpdate=%v writes=%d updated=%+v", tx.forUpdateHit, tx.updateWrites, updated)
		}
	})

	t.Run("interleaved_write_causes_version_conflict_with_zero_writes", func(t *testing.T) {
		t.Parallel()
		tx := newWikiAnnotationFakeTx()
		staleVer := WikiAnnotationStateVersion(wikiPageAnnotationFromStore(tx.row))

		tx.onForUpdate = func(f *wikiAnnotationFakeTx) {
			f.mu.Lock()
			f.row.Content = "Modified concurrently"
			f.row.UpdatedAt = pgtype.Timestamptz{Time: f.row.UpdatedAt.Time.Add(2 * time.Minute), Valid: true}
			f.mu.Unlock()
		}

		input, err := NormalizeUpdateWikiPageAnnotationInput(UpdateWikiPageAnnotationInput{
			Content:              strPtr("Stale writer update"),
			ExpectedStateVersion: staleVer,
		})
		if err != nil {
			t.Fatalf("normalize: %v", err)
		}
		_, err = updateWikiPageAnnotationInTx(context.Background(), tx, "account_sponsor_1", "tenant_1", "wanno_1", input)
		if !errors.Is(err, ErrVersionConflict) {
			t.Fatalf("err=%v want ErrVersionConflict", err)
		}
		if !tx.forUpdateHit || tx.updateWrites != 0 {
			t.Fatalf("expected FOR UPDATE with zero writes on conflict, forUpdate=%v writes=%d", tx.forUpdateHit, tx.updateWrites)
		}
	})

	t.Run("concurrent_racers_serialized_exactly_one_wins", func(t *testing.T) {
		t.Parallel()
		tx := newWikiAnnotationFakeTx()
		initialVer := WikiAnnotationStateVersion(wikiPageAnnotationFromStore(tx.row))

		start := make(chan struct{})
		results := make(chan error, 2)
		var wg sync.WaitGroup
		for _, candidate := range []string{"Update A", "Update B"} {
			wg.Add(1)
			go func(content string) {
				defer wg.Done()
				<-start
				// Serialize critical section like SELECT ... FOR UPDATE.
				tx.rowLock.Lock()
				defer tx.rowLock.Unlock()
				in, normErr := NormalizeUpdateWikiPageAnnotationInput(UpdateWikiPageAnnotationInput{
					Content:              strPtr(content),
					ExpectedStateVersion: initialVer,
				})
				if normErr != nil {
					results <- normErr
					return
				}
				_, callErr := updateWikiPageAnnotationInTx(context.Background(), tx, "account_sponsor_1", "tenant_1", "wanno_1", in)
				results <- callErr
			}(candidate)
		}
		close(start)
		wg.Wait()
		close(results)

		var succeeded, conflicts int
		for err := range results {
			switch {
			case err == nil:
				succeeded++
			case errors.Is(err, ErrVersionConflict):
				conflicts++
			default:
				t.Fatalf("unexpected concurrent error: %v", err)
			}
		}
		if succeeded != 1 || conflicts != 1 || tx.updateWrites != 1 {
			t.Fatalf("expected 1 success + 1 conflict + 1 DB write, got succeeded=%d conflicts=%d writes=%d", succeeded, conflicts, tx.updateWrites)
		}
	})
}
