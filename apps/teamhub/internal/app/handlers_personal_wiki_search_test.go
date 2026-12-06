package app

import (
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestParseWikiExcludePageKeys(t *testing.T) {
	if keys, ok := parseWikiExcludePageKeys(nil); !ok || len(keys) != 0 {
		t.Fatalf("nil exclude got keys=%v ok=%v", keys, ok)
	}
	raw := " projects/atlas.md, contacts/maya.md , projects/atlas.md , "
	keys, ok := parseWikiExcludePageKeys(&raw)
	if !ok || len(keys) != 2 || keys[0] != "projects/atlas.md" || keys[1] != "contacts/maya.md" {
		t.Fatalf("unexpected parsed excludes: keys=%v ok=%v", keys, ok)
	}
	oversized := strings.Repeat("a", maxWikiExcludeQueryBytes+1)
	if _, ok := parseWikiExcludePageKeys(&oversized); ok {
		t.Fatal("oversized exclude query was accepted")
	}
}

func TestPersonalWikiSearchAndRelatedModelConversions(t *testing.T) {
	docID := "doc_adr_1"
	heading := "Architecture > Caching"
	searchModel := personalWikiSearchModel(memoryclient.PersonalWikiSearchResponse{
		Mode:      nodeservicesinternal.PersonalWikiSearchMode("hybrid"),
		Reranked:  true,
		LatencyMs: 31,
		Items: []nodeservicesinternal.PersonalWikiSearchHit{
			{
				Collection:  "decisions",
				DocumentId:  &docID,
				Heading:     &heading,
				MatchSource: nodeservicesinternal.PersonalWikiSearchMatchSource("semantic"),
				PageKey:     "decisions/adr-001.md",
				Score:       0.91,
				Snippet:     "Bounded cache budget on 24 GB Mac",
				Title:       "ADR-001",
			},
		},
	})
	if searchModel.Mode != httpapi.PersonalWikiSearchMode("hybrid") || !searchModel.Reranked || searchModel.LatencyMs != 31 {
		t.Fatalf("unexpected search model: %+v", searchModel)
	}
	if len(searchModel.Items) != 1 || searchModel.Items[0].DocumentId == nil || *searchModel.Items[0].DocumentId != docID || searchModel.Items[0].Heading == nil || *searchModel.Items[0].Heading != heading {
		t.Fatalf("unexpected search model item: %+v", searchModel.Items)
	}

	sourceKey := "projects/atlas.md"
	relatedModel := personalWikiRelatedModel(memoryclient.PersonalWikiRelatedResponse{
		Mode:          nodeservicesinternal.PersonalWikiRelatedMode("semantic"),
		SourcePageKey: &sourceKey,
		Items: []nodeservicesinternal.PersonalWikiRelatedPage{
			{
				Collection: "topics",
				DocumentId: &docID,
				MatchMode:  nodeservicesinternal.PersonalWikiRelatedMatchMode("semantic"),
				PageKey:    "topics/omlx.md",
				Similarity: 0.85,
				Summary:    "Unified memory guidelines",
				Title:      "oMLX Tuning",
			},
		},
	})
	if relatedModel.Mode != httpapi.PersonalWikiRelatedMode("semantic") || relatedModel.SourcePageKey == nil || *relatedModel.SourcePageKey != sourceKey {
		t.Fatalf("unexpected related model: %+v", relatedModel)
	}
	if len(relatedModel.Items) != 1 || relatedModel.Items[0].Similarity != 0.85 {
		t.Fatalf("unexpected related model items: %+v", relatedModel.Items)
	}
}
