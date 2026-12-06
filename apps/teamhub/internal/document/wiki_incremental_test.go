package document

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
)

func TestNormalizeWikiRefreshTargets(t *testing.T) {
	pages, docs, err := normalizeWikiRefreshTargets(
		"",
		[]string{"topics/beta.md", "projects/alpha.md", "topics/beta.md"},
		[]string{"doc_2", "doc_1", "doc_2"},
	)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !slices.Equal(pages, []string{"projects/alpha.md", "topics/beta.md"}) {
		t.Fatalf("pages = %v, want sorted deduplicated keys", pages)
	}
	if !slices.Equal(docs, []string{"doc_1", "doc_2"}) {
		t.Fatalf("docs = %v, want sorted deduplicated IDs", docs)
	}

	// Mutually exclusive with capture_id.
	if _, _, err := normalizeWikiRefreshTargets("capture_1", []string{"projects/alpha.md"}, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("capture_id + page_keys: err = %v, want ErrInvalidInput", err)
	}
	if _, _, err := normalizeWikiRefreshTargets("capture_1", nil, []string{"doc_1"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("capture_id + document_ids: err = %v, want ErrInvalidInput", err)
	}

	// Rejects index pages, traversal, uppercase, and bad document IDs.
	for _, badKey := range []string{"index.md", "projects/index.md", "../secret.md", "Projects/Alpha.md", "projects/alpha.txt", ""} {
		if _, _, err := normalizeWikiRefreshTargets("", []string{badKey}, nil); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("page_key %q: err = %v, want ErrInvalidInput", badKey, err)
		}
	}
	for _, badDoc := range []string{"", "../doc", "doc with space", "doc;drop"} {
		if _, _, err := normalizeWikiRefreshTargets("", nil, []string{badDoc}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("document_id %q: err = %v, want ErrInvalidInput", badDoc, err)
		}
	}

	// Rejects over-limit slices.
	tooManyPages := make([]string, maxWikiRefreshTargetPageKeys+1)
	for i := range tooManyPages {
		tooManyPages[i] = fmt.Sprintf("projects/p-%d.md", i)
	}
	if _, _, err := normalizeWikiRefreshTargets("", tooManyPages, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("too many page_keys: err = %v, want ErrInvalidInput", err)
	}
	tooManyDocs := make([]string, maxWikiRefreshTargetDocumentIDs+1)
	for i := range tooManyDocs {
		tooManyDocs[i] = fmt.Sprintf("doc_%d", i)
	}
	if _, _, err := normalizeWikiRefreshTargets("", nil, tooManyDocs); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("too many document_ids: err = %v, want ErrInvalidInput", err)
	}
}

func TestWikiRefreshRequestHashWithTargets(t *testing.T) {
	if got, want := wikiRefreshRequestHashWithTargets("tenant_1", "", nil, nil), wikiRefreshRequestHash("tenant_1", ""); got != want {
		t.Fatal("untargeted hash diverged from legacy wikiRefreshRequestHash")
	}
	if got, want := wikiRefreshRequestHashWithTargets("tenant_1", "cap_1", nil, nil), wikiRefreshRequestHash("tenant_1", "cap_1"); got != want {
		t.Fatal("capture hash diverged from legacy wikiRefreshRequestHash")
	}
	full := wikiRefreshRequestHashWithTargets("tenant_1", "", nil, nil)
	pageA := wikiRefreshRequestHashWithTargets("tenant_1", "", []string{"projects/a.md"}, nil)
	pageB := wikiRefreshRequestHashWithTargets("tenant_1", "", []string{"projects/b.md"}, nil)
	docA := wikiRefreshRequestHashWithTargets("tenant_1", "", nil, []string{"doc_a"})
	if full == pageA || pageA == pageB || pageA == docA {
		t.Fatal("wikiRefreshRequestHashWithTargets collided across scopes")
	}
}

func TestExtractWikiPageCitations(t *testing.T) {
	markdown := `---
{"type":"Project","title":"LingerX","sources":[
  {"id":"R1","resource":"teamhub://rooms/room_beta/messages/msg_1"},
  {"id":"R2","resource":"teamhub://rooms/room_alpha/messages/msg_2"},
  {"id":"R3","resource":"teamhub://rooms/room_alpha/messages/msg_3"},
  {"id":"D1","resource":"document://doc_2/versions/ver_1"},
  {"id":"D2","resource":"teamhub://documents/doc_1/versions/ver_9"}
]}
---
See also [doc](teamhub://documents/doc_2/versions/ver_1).
`
	docs, rooms := extractWikiPageCitations(markdown)
	if !slices.Equal(docs, []string{"doc_1", "doc_2"}) {
		t.Fatalf("docs = %v, want [doc_1 doc_2]", docs)
	}
	if !slices.Equal(rooms, []string{"room_alpha", "room_beta"}) {
		t.Fatalf("rooms = %v, want [room_alpha room_beta]", rooms)
	}
}

type stubWikiIncrementalTrigger struct {
	events []WikiIncrementalTriggerEvent
	err    error
}

func (s *stubWikiIncrementalTrigger) OnWikiIncrementalEvent(_ context.Context, event WikiIncrementalTriggerEvent) error {
	s.events = append(s.events, event)
	return s.err
}

func TestWikiIncrementalTriggerNotification(t *testing.T) {
	var nilService *Service
	nilService.NotifyWikiDocumentFinalized(context.Background(), "tenant_1", "doc_1")
	nilService.NotifyWikiRoomSummaryUpdated(context.Background(), "tenant_1", "room_1", "", nil)

	svc := &Service{}
	// No trigger configured: safe no-op.
	svc.NotifyWikiDocumentFinalized(context.Background(), "tenant_1", "doc_1")

	stub := &stubWikiIncrementalTrigger{err: errors.New("best effort failure")}
	svc.ConfigureWikiIncrementalTrigger(stub)

	svc.NotifyWikiDocumentFinalized(context.Background(), "tenant_1", "doc_42")
	svc.NotifyWikiRoomSummaryUpdated(context.Background(), "tenant_1", "room_7", "actor_human", []string{"projects/lingerx.md"})
	// Missing required IDs are ignored.
	svc.NotifyWikiDocumentFinalized(context.Background(), "", "doc_42")
	svc.NotifyWikiRoomSummaryUpdated(context.Background(), "tenant_1", "", "", nil)

	if len(stub.events) != 2 {
		t.Fatalf("got %d events, want 2: %+v", len(stub.events), stub.events)
	}
	if stub.events[0].Kind != WikiTriggerDocumentFinalized || stub.events[0].DocumentID != "doc_42" || stub.events[0].OccurredAt.IsZero() {
		t.Fatalf("unexpected doc event: %+v", stub.events[0])
	}
	if stub.events[1].Kind != WikiTriggerRoomSummaryUpdated || stub.events[1].RoomID != "room_7" ||
		stub.events[1].OwnerActorID != "actor_human" || !slices.Equal(stub.events[1].PageKeys, []string{"projects/lingerx.md"}) {
		t.Fatalf("unexpected room event: %+v", stub.events[1])
	}

	svc.ConfigureWikiIncrementalTrigger(nil)
	svc.NotifyWikiDocumentFinalized(context.Background(), "tenant_1", "doc_99")
	if len(stub.events) != 2 {
		t.Fatalf("expected no events after clearing trigger, got %d", len(stub.events))
	}
}
