package document

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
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
