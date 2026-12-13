package integration_test

import (
	"context"
	"errors"
	"io"
	"testing"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

// TestCompanionWikiSyncAutoInitializesUpdatesAndDeletesPublishedPages verifies
// #1073 BP3 against real PostgreSQL constraints:
//   - Applying synced wiki pages on a fresh device with NO personal_wikis row
//     auto-initializes the Personal Wiki and publishes a readable revision.
//   - GetCurrentWikiDocumentRevision and OpenWikiDocumentVersion immediately
//     return the synced pages (matching ListWikiPages semantics).
//   - Updating an existing page creates a new version, deleting a page suspends
//     its binding, re-syncing a deleted page reactivates it, and deleting all
//     pages clears current_revision_id cleanly under personal_wikis_published_check.
func TestCompanionWikiSyncAutoInitializesUpdatesAndDeletesPublishedPages(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := context.Background()
	_, pool := newUnifiedDocumentActionsFixture(t)
	objects, err := artifactstore.NewLocalStore(t.TempDir(), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	service := document.NewWithObjectStore(pool, objects)

	// Confirm the Human has NO Personal Wiki root before Companion sync writes.
	beforeWiki, err := service.GetPersonalWiki(ctx, "account_document_a", "tenant_document_a")
	if err != nil {
		t.Fatalf("GetPersonalWiki before sync: %v", err)
	}
	if beforeWiki.ID != "" || beforeWiki.CurrentRevisionID != "" {
		t.Fatalf("expected empty wiki before sync, got %+v", beforeWiki)
	}

	readPublishedPages := func() map[string]string {
		t.Helper()
		rev, revErr := service.GetCurrentWikiDocumentRevision(ctx, "actor_human_a")
		if revErr != nil {
			t.Fatalf("GetCurrentWikiDocumentRevision: %v", revErr)
		}
		out := make(map[string]string, len(rev.Pages))
		for _, page := range rev.Pages {
			rc, openErr := service.OpenWikiDocumentVersion(ctx, "actor_human_a", rev.ID, page.DocumentID, page.DocumentVersionID)
			if openErr != nil {
				t.Fatalf("OpenWikiDocumentVersion(%s): %v", page.PageKey, openErr)
			}
			raw, readErr := io.ReadAll(rc)
			_ = rc.Close()
			if readErr != nil {
				t.Fatalf("read %s: %v", page.PageKey, readErr)
			}
			out[page.PageKey] = string(raw)
		}
		return out
	}

	// 1. Fresh-device sync auto-initializes Personal Wiki and publishes pages
	//    (including a lossless .conflict-<device>-<ts>.md page with uppercase timestamp).
	err = service.ApplyCompanionWikiPages(ctx, "tenant_document_a", "account_document_a", []document.CompanionWikiPageWrite{
		{PageKey: "index.md", Markdown: []byte("# Living Wiki Index v1\n")},
		{PageKey: "topics/arch.md", Markdown: []byte("# Architecture v1\n")},
		{PageKey: "topics/Arch.conflict-DeviceB-20261213T180000Z.md", Markdown: []byte("# Conflict Copy\n")},
	})
	if err != nil {
		t.Fatalf("ApplyCompanionWikiPages initial write: %v", err)
	}

	afterWiki, err := service.GetPersonalWiki(ctx, "account_document_a", "tenant_document_a")
	if err != nil {
		t.Fatalf("GetPersonalWiki after sync: %v", err)
	}
	if afterWiki.ID == "" || afterWiki.CurrentRevisionID == "" {
		t.Fatalf("expected auto-initialized published wiki, got %+v", afterWiki)
	}

	pages := readPublishedPages()
	if len(pages) != 3 ||
		pages["index.md"] != "# Living Wiki Index v1\n" ||
		pages["topics/arch.md"] != "# Architecture v1\n" ||
		pages["topics/arch.conflict-deviceb-20261213t180000z.md"] != "# Conflict Copy\n" {
		t.Fatalf("unexpected published pages after initial sync: %+v", pages)
	}

	// 2. Update topics/arch.md and delete the conflict sibling page.
	err = service.ApplyCompanionWikiPages(ctx, "tenant_document_a", "account_document_a", []document.CompanionWikiPageWrite{
		{PageKey: "topics/arch.md", Markdown: []byte("# Architecture v2\n")},
		{PageKey: "topics/Arch.conflict-DeviceB-20261213T180000Z.md", Deleted: true},
	})
	if err != nil {
		t.Fatalf("ApplyCompanionWikiPages update+delete: %v", err)
	}

	pages = readPublishedPages()
	if len(pages) != 2 || pages["index.md"] != "# Living Wiki Index v1\n" || pages["topics/arch.md"] != "# Architecture v2\n" {
		t.Fatalf("unexpected published pages after update+delete: %+v", pages)
	}

	// 3. Delete all remaining pages -> clears current_revision_id cleanly so
	//    GetCurrentWikiDocumentRevision returns ErrNotFound without violating
	//    personal_wikis_published_check.
	err = service.ApplyCompanionWikiPages(ctx, "tenant_document_a", "account_document_a", []document.CompanionWikiPageWrite{
		{PageKey: "index.md", Deleted: true},
		{PageKey: "topics/arch.md", Deleted: true},
	})
	if err != nil {
		t.Fatalf("ApplyCompanionWikiPages delete all: %v", err)
	}
	if _, revErr := service.GetCurrentWikiDocumentRevision(ctx, "actor_human_a"); !errors.Is(revErr, document.ErrNotFound) {
		t.Fatalf("GetCurrentWikiDocumentRevision after deleting all pages = %v, want ErrNotFound", revErr)
	}

	// 4. Re-adding a previously deleted page reactivates its binding and republishes cleanly.
	err = service.ApplyCompanionWikiPages(ctx, "tenant_document_a", "account_document_a", []document.CompanionWikiPageWrite{
		{PageKey: "topics/arch.md", Markdown: []byte("# Architecture v3 (restored)\n")},
	})
	if err != nil {
		t.Fatalf("ApplyCompanionWikiPages restore deleted page: %v", err)
	}
	pages = readPublishedPages()
	if len(pages) != 1 || pages["topics/arch.md"] != "# Architecture v3 (restored)\n" {
		t.Fatalf("unexpected published pages after restore: %+v", pages)
	}
}
