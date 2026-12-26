package app

import (
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestPersonalWikiModelMapsDiagnostics(t *testing.T) {
	t.Parallel()
	succeededAt := time.Date(2026, 12, 4, 19, 47, 6, 0, time.UTC)
	failedAt := time.Date(2026, 12, 5, 17, 58, 54, 0, time.UTC)
	decidedAt := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)

	model := personalWikiModel(document.PersonalWiki{
		ID:                  "wiki_1",
		TenantID:            "tenant_1",
		OwnerActorID:        "actor_1",
		PublishedGeneration: 2,
		State:               "failed",
		LatestRefreshID:     "refresh_2",
		CurrentRevisionID:   "rev_2",
		CreatedAt:           succeededAt,
		UpdatedAt:           failedAt,
		Diagnostics: &document.WikiRefreshDiagnostics{
			LastSucceededAt: &succeededAt,
			LastFailedAt:    &failedAt,
			LatestRefresh: &document.WikiDiagnosticsLatestRefresh{
				ID:                "refresh_2",
				Status:            "failed",
				Outcome:           "failed",
				ErrorCode:         "candidate_unavailable",
				CreatedAt:         failedAt.Add(-time.Hour),
				UpdatedAt:         failedAt,
				SourcesDeferred:   true,
				FollowupRequested: false,
			},
			Sources: document.WikiSourceDiagnostics{
				UsableCount:    353,
				PublishedCount: 165,
				PendingCount:   190,
				DeferredCount:  2,
				ExcludedCount:  1,
				DeferredSamples: []document.WikiDeferredSourceSample{
					{SourceID: "doc_1", SourceKind: "document", Title: "Architecture.md", Status: "unsettled", Tries: 1},
					{SourceID: "sess_1", SourceKind: "session", Title: "Core Room 2026-12-05", Status: "pending", Tries: 0},
				},
				ExcludedSamples: []document.WikiExcludedSourceSample{
					{DocumentID: "doc_2", Title: "build.patch", Source: "my_pages", Reason: "unsupported_type", DecidedAt: &decidedAt},
				},
			},
			Collections: document.WikiCollectionCounts{
				Projects: 5,
				Topics:   2,
				Contacts: 1,
				Clients:  0,
				Sessions: 0,
				Adrs:     3,
				Runbooks: 2,
				Ideas:    4,
				Total:    17,
			},
		},
	})

	if model.FailureReason != nil {
		t.Fatalf("FailureReason = %v, want nil for non-runtime error code", *model.FailureReason)
	}
	if model.Diagnostics == nil || model.Diagnostics.LatestRefresh == nil {
		t.Fatal("expected Diagnostics and LatestRefresh to be mapped")
	}
	if got := *model.Diagnostics.LatestRefresh.ErrorCode; got != httpapi.PersonalWikiDispatchFailureReason("candidate_unavailable") {
		t.Fatalf("LatestRefresh.ErrorCode = %q, want candidate_unavailable", got)
	}
	if !model.Diagnostics.LatestRefresh.SourcesDeferred {
		t.Fatal("expected SourcesDeferred = true")
	}
	if model.Diagnostics.Sources.PendingCount != 190 || model.Diagnostics.Sources.DeferredCount != 2 || model.Diagnostics.Sources.ExcludedCount != 1 {
		t.Fatalf("unexpected source counts: %+v", model.Diagnostics.Sources)
	}
	if len(model.Diagnostics.Sources.DeferredSamples) != 2 || len(model.Diagnostics.Sources.ExcludedSamples) != 1 {
		t.Fatalf("unexpected samples: deferred=%d excluded=%d",
			len(model.Diagnostics.Sources.DeferredSamples), len(model.Diagnostics.Sources.ExcludedSamples))
	}
	if model.Diagnostics.Collections.Projects != 5 ||
		model.Diagnostics.Collections.Adrs == nil || *model.Diagnostics.Collections.Adrs != 3 ||
		model.Diagnostics.Collections.Runbooks == nil || *model.Diagnostics.Collections.Runbooks != 2 ||
		model.Diagnostics.Collections.Ideas == nil || *model.Diagnostics.Collections.Ideas != 4 ||
		model.Diagnostics.Collections.Total != 17 {
		t.Fatalf("unexpected collection counts: %+v", model.Diagnostics.Collections)
	}
}

func TestPersonalWikiGraphCSP(t *testing.T) {
	t.Parallel()
	for _, directive := range []string{"sandbox allow-scripts;", "default-src 'none';", "script-src 'unsafe-inline';", "connect-src 'none';"} {
		if !strings.Contains(personalWikiGraphCSP, directive) {
			t.Errorf("missing offline graph policy %q", directive)
		}
	}
	if strings.Contains(personalWikiGraphCSP, "https:") {
		t.Fatal("graph policy allows external resources")
	}
}

func TestPersonalMemoryEntryModelForwardsSummaryStatus(t *testing.T) {
	now := time.Date(2026, 12, 23, 2, 43, 0, 0, time.UTC)
	unavailable := nodeservicesinternal.MeetingSummaryStatusUnavailable
	canRegenerate := true

	entry := personalMemoryEntryModel(memoryclient.MemoryEntry{
		Id:        "meeting_1",
		Kind:      nodeservicesinternal.MemoryEntryKindMeeting,
		Path:      "Meetings/2026/12/23/Meeting 10-43-00",
		Title:     "Founder interview",
		UpdatedAt: now,
		Meeting: &nodeservicesinternal.MeetingFiles{
			CaptureId:            "capture_1",
			StartedAt:            now,
			RecordingDocumentId:  "doc_rec",
			RecordingVersionId:   "ver_rec",
			RecordingFilename:    "recording.m4a",
			TranscriptDocumentId: "doc_tr",
			TranscriptVersionId:  "ver_tr",
			SummaryReady:         false,
			SummaryStatus:        &unavailable,
			CanRegenerate:        &canRegenerate,
		},
	})

	if entry.Meeting == nil || entry.Meeting.SummaryStatus == nil {
		t.Fatalf("expected SummaryStatus to be forwarded")
	}
	if *entry.Meeting.SummaryStatus != httpapi.MeetingSummaryStatusUnavailable {
		t.Fatalf("got SummaryStatus %q, want %q", *entry.Meeting.SummaryStatus, httpapi.MeetingSummaryStatusUnavailable)
	}
	if entry.Meeting.CanRegenerate == nil || !*entry.Meeting.CanRegenerate {
		t.Fatalf("expected CanRegenerate=true to be forwarded")
	}

	legacy := personalMemoryEntryModel(memoryclient.MemoryEntry{
		Id:        "meeting_2",
		Kind:      nodeservicesinternal.MemoryEntryKindMeeting,
		Path:      "Meetings/2026/12/23/Meeting 10-43-00",
		Title:     "Legacy meeting",
		UpdatedAt: now,
		Meeting: &nodeservicesinternal.MeetingFiles{
			CaptureId:            "capture_2",
			StartedAt:            now,
			RecordingDocumentId:  "doc_rec",
			RecordingVersionId:   "ver_rec",
			RecordingFilename:    "recording.m4a",
			TranscriptDocumentId: "doc_tr",
			TranscriptVersionId:  "ver_tr",
			SummaryReady:         false,
		},
	})
	if legacy.Meeting == nil || legacy.Meeting.SummaryStatus != nil || legacy.Meeting.CanRegenerate != nil {
		t.Fatalf("expected nil SummaryStatus and CanRegenerate to remain nil")
	}
}
