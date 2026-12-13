package integration_test

import (
	"fmt"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
)

func TestWikiProposalAcceptTriggersRealRefreshAndPublishesPages(t *testing.T) {
	allowParallelIntegrationTest(t)

	initialPages := []document.WikiPageCandidate{
		{PageKey: "index.md", Markdown: []byte("# Personal Wiki\n\nOverview.\n")},
		{
			PageKey: "projects/lingerx.md",
			Markdown: []byte(
				"---\ntitle: Internal Metadata\nsecret_tag: hidden_frontmatter\n---\n\n" +
					"# LingerX Architecture\n\nPostgreSQL-first control plane.\n",
			),
		},
	}
	generator := &recordingWikiCandidateGenerator{
		response: document.WikiCandidateGenerationResult{Pages: initialPages},
	}
	options := document.WikiRefreshDispatchOptions{GenerationTimeout: time.Hour, MaxAttempts: 1}
	fixture := newUnifiedWikiDispatchCase(t, "proposal-e2e", generator, options)

	// Publish baseline revision so all prior sources are settled (zero pending source drift).
	if worked, err := deliverWikiAttempt(t, fixture.pool, fixture.dispatcher, fixture.admission.ID); err != nil || !worked {
		t.Fatalf("baseline deliverWikiAttempt worked=%v err=%v", worked, err)
	}
	var baselineRevID string
	if err := fixture.pool.QueryRow(fixture.ctx,
		`SELECT coalesce(current_revision_id, '') FROM personal_wikis WHERE id = 'wiki_document_a'`,
	).Scan(&baselineRevID); err != nil || baselineRevID == "" {
		t.Fatalf("baseline current_revision_id=%q err=%v", baselineRevID, err)
	}

	// 1. Verify published Wiki context mount reads real Markdown (stripping YAML frontmatter
	// and extracting the H1 heading) instead of flattened document_texts.search_text.
	readyDocumentTexts(t, fixture.pool, fixture.objects, nil)
	ctxTx, err := fixture.pool.Begin(fixture.ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ctxTx.Rollback(fixture.ctx) }()
	mountedBlock, mountedPages, err := taskdelegation.MountPersonalWikiContextInTx(
		fixture.ctx,
		store.New(ctxTx),
		"tenant_document_a",
		"actor_human_a",
		"projects/lingerx",
		"Audit control plane",
		"Verify architecture details",
		false,
	)
	if err != nil {
		t.Fatalf("MountPersonalWikiContextInTx failed: %v", err)
	}
	if len(mountedPages) != 1 || mountedPages[0] != "projects/lingerx" {
		t.Fatalf("mountedPages = %v, want [projects/lingerx]", mountedPages)
	}
	if !strings.Contains(mountedBlock, "### LingerX Architecture (`projects/lingerx`)") {
		t.Fatalf("expected H1 heading from real Markdown, got:\n%s", mountedBlock)
	}
	if strings.Contains(mountedBlock, "secret_tag:") || strings.Contains(mountedBlock, "hidden_frontmatter") {
		t.Fatalf("YAML frontmatter leaked into mounted context:\n%s", mountedBlock)
	}
	_ = ctxTx.Rollback(fixture.ctx)

	// 2. Accept an oversized 4,000-rune / 20-citation proposal targeting a BRAND-NEW page
	// (adrs/river-queue) with zero other source changes. Verify:
	// - DecideWikiProposal returns RefreshQueued == true
	// - Annotation stays <= 2,000 runes, keeps clean label + proposer + citations
	// - Internal wiki_source_items doc is NOT in document_placements (My pages)
	// - WikiRefreshDispatcher dispatches with Changes.Added containing 100% untruncated content
	// - Settlement publishes a new Wiki revision containing adrs/river-queue.md
	refs := make([]string, 0, document.MaxWikiProposalSourceRefs)
	for i := 0; i < document.MaxWikiProposalSourceRefs; i++ {
		refs = append(refs, fmt.Sprintf("https://github.com/oldwinter/linger/pull/%04d", 1000+i))
	}
	fullBody := strings.Repeat("River on PostgreSQL keeps transactional job enqueueing. ", 70) + "TAIL_4000_MARKER"
	if utf8.RuneCountInString(fullBody) > document.MaxWikiProposalContentRunes {
		fullBody = string([]rune(fullBody)[:document.MaxWikiProposalContentRunes-16]) + "TAIL_4000_MARKER"
	}

	proposal, err := fixture.service.CreateWikiProposal(fixture.ctx, document.CreateWikiProposalInput{
		TenantID:        "tenant_document_a",
		OwnerActorID:    "actor_human_a",
		ProposerActorID: "actor_agent_a",
		PageKey:         "adrs/river-queue",
		Kind:            document.WikiProposalAddADR,
		Title:           "Adopt River on PostgreSQL",
		TargetSection:   "Decision",
		Content:         fullBody,
		SourceRefs:      refs,
	})
	if err != nil {
		t.Fatalf("CreateWikiProposal failed: %v", err)
	}

	accepted, err := fixture.service.DecideWikiProposal(
		fixture.ctx,
		"account_document_a",
		"tenant_document_a",
		document.DecideWikiProposalInput{
			ProposalID:   proposal.ID,
			Decision:     document.WikiProposalDecisionAccept,
			DecisionNote: "Approved for production rollout",
		},
	)
	if err != nil {
		t.Fatalf("DecideWikiProposal accept failed: %v", err)
	}
	if !accepted.RefreshQueued {
		t.Fatalf("expected RefreshQueued=true when approving proposal for new page")
	}
	if accepted.Annotation == nil {
		t.Fatalf("expected merged annotation on accept")
	}
	if utf8.RuneCountInString(accepted.Annotation.Content) > document.MaxWikiAnnotationContentRunes {
		t.Fatalf("annotation exceeded cap: %d", utf8.RuneCountInString(accepted.Annotation.Content))
	}
	if strings.Contains(accepted.Annotation.Content, "[add_adr]") {
		t.Fatalf("annotation leaked internal enum prefix: %q", accepted.Annotation.Content)
	}
	if !strings.Contains(accepted.Annotation.Content, "Sources: "+refs[0]) {
		t.Fatalf("annotation lost source citations: %q", accepted.Annotation.Content)
	}

	// Internal proposal source document must exist, have ready text, and never appear in My pages.
	var sourceDocID string
	var placementCount int
	if err := fixture.pool.QueryRow(fixture.ctx,
		`SELECT item.document_id,
		        (SELECT count(*)::int FROM document_placements p WHERE p.document_id = item.document_id)
		   FROM wiki_source_items item
		  WHERE item.tenant_id = 'tenant_document_a'
		    AND item.owner_actor_id = 'actor_human_a'
		    AND item.source_key = $1`,
		"proposal:"+proposal.ID,
	).Scan(&sourceDocID, &placementCount); err != nil {
		t.Fatalf("proposal wiki_source_items lookup failed: %v", err)
	}
	if placementCount != 0 {
		t.Fatalf("proposal source doc leaked into document_placements: count=%d", placementCount)
	}

	var queuedRefreshID string
	if err := fixture.pool.QueryRow(fixture.ctx,
		`SELECT id FROM document_wiki_refreshes
		  WHERE wiki_id = 'wiki_document_a' AND status = 'staging'
		  ORDER BY created_at DESC LIMIT 1`,
	).Scan(&queuedRefreshID); err != nil {
		t.Fatalf("expected queued refresh after proposal approval: %v", err)
	}

	generator.mu.Lock()
	generator.response = document.WikiCandidateGenerationResult{
		Pages: append(initialPages, document.WikiPageCandidate{
			PageKey:  "adrs/river-queue.md",
			Markdown: []byte("# Adopt River on PostgreSQL\n\nApproved ADR.\n"),
		}),
	}
	generator.mu.Unlock()

	if worked, err := deliverWikiAttempt(t, fixture.pool, fixture.dispatcher, queuedRefreshID); err != nil || !worked {
		t.Fatalf("proposal refresh deliverWikiAttempt worked=%v err=%v", worked, err)
	}

	calls := generator.callsSnapshot()
	if len(calls) != 2 {
		t.Fatalf("generator calls = %d, want 2 (baseline + proposal refresh)", len(calls))
	}
	proposalCall := calls[1]
	if len(proposalCall.Changes.Added) != 1 || proposalCall.Changes.Added[0].DocumentID != sourceDocID {
		t.Fatalf("expected proposal source doc %s in Changes.Added, got %+v", sourceDocID, proposalCall.Changes.Added)
	}
	dispatchedBody := string(proposalCall.Changes.Added[0].Content)
	if !strings.Contains(dispatchedBody, "TAIL_4000_MARKER") {
		t.Fatalf("dispatched proposal source lost 4,000-rune tail")
	}
	for _, ref := range refs {
		if !strings.Contains(dispatchedBody, "- "+ref) {
			t.Fatalf("dispatched proposal source dropped citation %q", ref)
		}
	}
	foundAnnotation := false
	for _, ann := range proposalCall.Annotations {
		if ann.PageKey == "adrs/river-queue" && strings.Contains(ann.Content, "Adopt River on PostgreSQL") {
			foundAnnotation = true
		}
	}
	if !foundAnnotation {
		t.Fatalf("expected proposal annotation in generation request, got %+v", proposalCall.Annotations)
	}

	var revAfterNewPage string
	var publishedNewPage bool
	if err := fixture.pool.QueryRow(fixture.ctx,
		`SELECT coalesce(current_revision_id, ''),
		        EXISTS(SELECT 1 FROM document_wiki_pages WHERE wiki_id = 'wiki_document_a' AND page_key = 'adrs/river-queue.md')
		   FROM personal_wikis WHERE id = 'wiki_document_a'`,
	).Scan(&revAfterNewPage, &publishedNewPage); err != nil {
		t.Fatalf("lookup post-proposal wiki state failed: %v", err)
	}
	if revAfterNewPage == baselineRevID || !publishedNewPage {
		t.Fatalf("expected published new page in new revision: rev=%q (baseline=%q) published=%v",
			revAfterNewPage, baselineRevID, publishedNewPage)
	}

	// 3. Approve a second proposal targeting an EXISTING published page (projects/lingerx)
	// on the same day with zero other source changes and verify it also triggers a real refresh.
	updateProposal, err := fixture.service.CreateWikiProposal(fixture.ctx, document.CreateWikiProposalInput{
		TenantID:        "tenant_document_a",
		OwnerActorID:    "actor_human_a",
		ProposerActorID: "actor_agent_a",
		PageKey:         "projects/lingerx",
		Kind:            document.WikiProposalCorrection,
		Title:           "Update PostgreSQL version",
		Content:         "Minimum PostgreSQL version is 17.",
		SourceRefs:      []string{"PR #1115"},
	})
	if err != nil {
		t.Fatalf("CreateWikiProposal update failed: %v", err)
	}
	updateAccepted, err := fixture.service.DecideWikiProposal(
		fixture.ctx,
		"account_document_a",
		"tenant_document_a",
		document.DecideWikiProposalInput{
			ProposalID: updateProposal.ID,
			Decision:   document.WikiProposalDecisionAccept,
		},
	)
	if err != nil {
		t.Fatalf("DecideWikiProposal update accept failed: %v", err)
	}
	if !updateAccepted.RefreshQueued {
		t.Fatalf("expected RefreshQueued=true when approving correction for existing page")
	}
	var secondRefreshID string
	if err := fixture.pool.QueryRow(fixture.ctx,
		`SELECT id FROM document_wiki_refreshes
		  WHERE wiki_id = 'wiki_document_a' AND status = 'staging'
		  ORDER BY created_at DESC LIMIT 1`,
	).Scan(&secondRefreshID); err != nil {
		t.Fatalf("expected second queued refresh: %v", err)
	}
	if secondRefreshID == queuedRefreshID {
		t.Fatalf("expected distinct refresh ID for second approval on same day")
	}

	generator.mu.Lock()
	generator.response = document.WikiCandidateGenerationResult{
		Pages: []document.WikiPageCandidate{
			{PageKey: "index.md", Markdown: []byte("# Personal Wiki\n\nOverview.\n")},
			{PageKey: "projects/lingerx.md", Markdown: []byte("# LingerX Architecture\n\nMinimum PostgreSQL version is 17.\n")},
			{PageKey: "adrs/river-queue.md", Markdown: []byte("# Adopt River on PostgreSQL\n\nApproved ADR.\n")},
		},
	}
	generator.mu.Unlock()

	if worked, err := deliverWikiAttempt(t, fixture.pool, fixture.dispatcher, secondRefreshID); err != nil || !worked {
		t.Fatalf("second proposal refresh deliverWikiAttempt worked=%v err=%v", worked, err)
	}
	var revAfterUpdate string
	if err := fixture.pool.QueryRow(fixture.ctx,
		`SELECT coalesce(current_revision_id, '') FROM personal_wikis WHERE id = 'wiki_document_a'`,
	).Scan(&revAfterUpdate); err != nil || revAfterUpdate == revAfterNewPage {
		t.Fatalf("expected new revision after update proposal: rev=%q prev=%q err=%v", revAfterUpdate, revAfterNewPage, err)
	}
}
