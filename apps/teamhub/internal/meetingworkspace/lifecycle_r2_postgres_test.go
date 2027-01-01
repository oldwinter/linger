package meetingworkspace_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
)

func seedAudioDocVersion(
	t *testing.T,
	pool *pgxpool.Pool,
	tenantID, actorID, docID, verID, objKey, mediaType, filename string,
) {
	t.Helper()
	ctx := t.Context()
	format := "file"
	if strings.HasPrefix(mediaType, "text/") {
		format = "markdown"
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
		VALUES ($1, $2, $3, $4, $5, 'human', $5, 'human', 'active')
		ON CONFLICT (id) DO NOTHING
	`, docID, tenantID, filename, format, actorID); err != nil {
		t.Fatalf("seed doc %s: %v", docID, err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_versions(
			id, tenant_id, document_id, version_number, filename, representation_format,
			media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id
		) VALUES (
			$1, $2, $3, 1, $4, $5,
			$6, 2048, repeat('e', 64), $7, 'ordinary_upload', $8
		)
	`, verID, tenantID, docID, filename, format, mediaType, objKey, actorID); err != nil {
		t.Fatalf("seed doc version %s: %v", verID, err)
	}
}

func TestP0ProvenCaptureBoundAudioOnlySecurityPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantA   = "tenant_p0_a"
		tenantB   = "tenant_p0_b"
		meetingID = "cap_p0_main"
		seg0Key   = "object_a0000000000000000000000000000001"
		sharedKey = "object_a0000000000000000000000000000002"
		otherKey  = "object_a0000000000000000000000000000003"
		mdKey     = "object_a0000000000000000000000000000004"
	)

	seedTenantHumanRoom(t, pool, tenantA, "acc_p0_a", "act_p0_a", "Alice", "room_p0_a")
	seedTenantHumanRoom(t, pool, tenantB, "acc_p0_b", "act_p0_b", "Eve", "room_p0_b")
	seedFinalizedCapture(t, pool, tenantA, "room_p0_a", "act_p0_a", meetingID, "vs_p0_main", seg0Key, "", "", time.Now().UTC().Add(-48*time.Hour), true)

	// Seed a non-audio markdown document version in tenantA, a cross-tenant audio version in tenantB,
	// and a shared audio version whose object_key is ALSO referenced by an unrelated document_assets row.
	seedAudioDocVersion(t, pool, tenantA, "act_p0_a", "doc_p0_md", "dver_p0_md", mdKey, "text/markdown", "notes.md")
	seedAudioDocVersion(t, pool, tenantB, "act_p0_b", "doc_p0_other", "dver_p0_other", otherKey, "audio/wav", "other.wav")
	seedAudioDocVersion(t, pool, tenantA, "act_p0_a", "doc_p0_shared", "dver_p0_shared", sharedKey, "audio/wav", "shared.wav")
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_assets(id, tenant_id, document_id, content_object_id, filename, media_type, size_bytes, sha256, status, created_by_actor_id)
		VALUES ('dasset_p0_shared', $1, 'doc_p0_md', $2, 'embedded.wav', 'audio/wav', 2048, repeat('f', 64), 'available', 'act_p0_a')
	`, tenantA, sharedKey); err != nil {
		t.Fatalf("seed shared document_asset: %v", err)
	}

	var sttCalls atomic.Int32
	var deletedKeys []string
	var delMu sync.Mutex
	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			delMu.Lock()
			deletedKeys = append(deletedKeys, key)
			delMu.Unlock()
			return nil
		},
		RetranscribeAudio: func(_ context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			return meetingworkspace.RetranscribeAudioResult{STTProvider: "local"}, nil
		},
	})

	// 1. Bare caller-supplied audio_object_key without verified server media record MUST fail closed.
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      "acc_p0_a",
		TenantID:       tenantA,
		OwnerActorID:   "act_p0_a",
		MeetingID:      meetingID,
		IdempotencyKey: "p0-bare-objkey-1",
		Complete:       true,
		Audio: meetingworkspace.ContinuationAudioMetadata{
			ObjectKey:  otherKey,
			MediaType:  "audio/wav",
			DurationMS: 10_000,
		},
	}); !errors.Is(err, meetingworkspace.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bare audio_object_key, got %v", err)
	}

	// 2. Non-audio (text/markdown) document_version_id MUST fail closed.
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      "acc_p0_a",
		TenantID:       tenantA,
		OwnerActorID:   "act_p0_a",
		MeetingID:      meetingID,
		IdempotencyKey: "p0-non-audio-1",
		Complete:       true,
		Audio: meetingworkspace.ContinuationAudioMetadata{
			DocumentVersionID: "dver_p0_md",
			DurationMS:        10_000,
		},
	}); !errors.Is(err, meetingworkspace.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for non-audio document_version_id, got %v", err)
	}

	// 3. Cross-tenant audio_document_version_id MUST fail closed.
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      "acc_p0_a",
		TenantID:       tenantA,
		OwnerActorID:   "act_p0_a",
		MeetingID:      meetingID,
		IdempotencyKey: "p0-cross-tenant-1",
		Complete:       true,
		Audio: meetingworkspace.ContinuationAudioMetadata{
			DocumentVersionID: "dver_p0_other",
			DurationMS:        10_000,
		},
	}); !errors.Is(err, meetingworkspace.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for cross-tenant audio_document_version_id, got %v", err)
	}

	// 4. Shared audio object referenced by another document_asset MUST fail closed on resume!
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      "acc_p0_a",
		TenantID:       tenantA,
		OwnerActorID:   "act_p0_a",
		MeetingID:      meetingID,
		IdempotencyKey: "p0-shared-asset-1",
		Complete:       true,
		Audio: meetingworkspace.ContinuationAudioMetadata{
			DocumentVersionID: "dver_p0_shared",
			DurationMS:        10_000,
		},
	}); !errors.Is(err, meetingworkspace.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for shared audio object, got %v", err)
	}

	// 5. If seg0Key ALSO becomes referenced by a document_asset later, BOTH
	// RetranscribeMeeting (pre-STT read) AND SweepAudioRetentionAt (pre-delete)
	// MUST fail closed and NEVER read or delete the shared object!
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_assets(id, tenant_id, document_id, content_object_id, filename, media_type, size_bytes, sha256, status, created_by_actor_id)
		VALUES ('dasset_p0_seg0_shared', $1, 'doc_p0_md', $2, 'copied.m4a', 'audio/mp4', 4096, repeat('c', 64), 'available', 'act_p0_a')
	`, tenantA, seg0Key); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ('acc_p0_a', $1, '1d')
	`, tenantA); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                "acc_p0_a",
		TenantID:                 tenantA,
		OwnerActorID:             "act_p0_a",
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "p0-retranscribe-shared-1",
	}); !errors.Is(err, meetingworkspace.ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained when audio object has external reference before STT, got %v", err)
	}
	if sttCalls.Load() != 0 {
		t.Fatalf("STT provider must not be called for shared audio object, calls=%d", sttCalls.Load())
	}

	report, sweepErr := svc.SweepAudioRetentionAt(ctx, time.Now().UTC())
	if sweepErr == nil || report.Deleted != 0 || report.Failed != 1 {
		t.Fatalf("expected sweep to refuse deleting shared audio object: report=%+v err=%v", report, sweepErr)
	}
	delMu.Lock()
	gotDeleted := append([]string(nil), deletedKeys...)
	delMu.Unlock()
	if len(gotDeleted) != 0 {
		t.Fatalf("P0 VIOLATION: shared object was deleted! deletedKeys=%v", gotDeleted)
	}
}

func TestP1_2ConcurrentSameKeyRetriesSingleProviderInvocationPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p1_2"
		accountID = "acc_p1_2"
		actorID   = "act_p1_2"
		roomID    = "room_p1_2"
		meetingID = "cap_p1_2"
		seriesID  = "series_p1_2"
		seg0Key   = "object_b0000000000000000000000000000001"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingID, "vs_p1_2", seg0Key, seriesID, `{"title":"Concurrent Sync","sections":[{"key":"decisions","heading":"Decisions","bullets":["Proceed"]}]}`, time.Now().UTC().Add(-2*time.Hour), true)

	var sttCalls atomic.Int32
	var llmCalls atomic.Int32
	var summaryCalls atomic.Int32

	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		RetranscribeAudio: func(ctx context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			select {
			case <-time.After(150 * time.Millisecond):
			case <-ctx.Done():
				return meetingworkspace.RetranscribeAudioResult{}, ctx.Err()
			}
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				STTModelID:  "sensevoice-small",
				Utterances: []meetingworkspace.RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "Single execution retranscribe."},
				},
			}, nil
		},
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			summaryCalls.Add(1)
			return "pending", nil
		},
		PreBriefLocalSynthesizer: preBriefSynthFunc(func(ctx context.Context, _ meetingworkspace.PreBriefSynthesisRequest) (meetingworkspace.PreBriefSynthesisOutput, error) {
			llmCalls.Add(1)
			select {
			case <-time.After(150 * time.Millisecond):
			case <-ctx.Done():
				return meetingworkspace.PreBriefSynthesisOutput{}, ctx.Err()
			}
			return meetingworkspace.PreBriefSynthesisOutput{
				Headline:        "Single Invocation Brief",
				Sections:        []meetingworkspace.PreBriefSection{{Heading: "Carryover", Bullets: []string{"Verify concurrency"}}},
				SuggestedAgenda: []string{"Confirm results"},
				ModelName:       "local-test",
			}, nil
		}),
	})

	// 1. 6 concurrent RetranscribeMeeting calls with identical IdempotencyKey -> strictly 1 STT call + 1 summary trigger!
	const workers = 6
	retResults := make([]meetingworkspace.RetranscribeMeetingResult, workers)
	retErrs := make([]error, workers)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			retResults[idx], retErrs[idx] = svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
				AccountID:                accountID,
				TenantID:                 tenantID,
				OwnerActorID:             actorID,
				MeetingID:                meetingID,
				ConfirmReplaceTranscript: true,
				IdempotencyKey:           "concurrent-retranscribe-key-1",
			})
		}(i)
	}
	close(start)
	wg.Wait()

	if sttCalls.Load() != 1 {
		t.Fatalf("P1-2 VIOLATION: expected strictly 1 STT invocation under concurrent retries, got %d", sttCalls.Load())
	}
	if summaryCalls.Load() != 1 {
		t.Fatalf("P1-2 VIOLATION: expected strictly 1 summary refresh trigger, got %d", summaryCalls.Load())
	}
	sawSummaryTriggered := false
	for i := range workers {
		if retErrs[i] != nil {
			t.Fatalf("concurrent retranscribe worker %d failed: %v", i, retErrs[i])
		}
		if retResults[i].RetranscribeCount != 1 || !retResults[i].MemoPreserved || retResults[i].RevisionVersion != retResults[0].RevisionVersion {
			t.Fatalf("worker %d mismatch: got=%+v want=%+v", i, retResults[i], retResults[0])
		}
		if retResults[i].SummaryTriggered && retResults[i].SummaryStatus == "pending" {
			sawSummaryTriggered = true
		}
	}
	if !sawSummaryTriggered {
		t.Fatalf("expected leader worker to report SummaryTriggered=true with SummaryStatus=pending")
	}
	// Post-completion replay must observe the updated summary flags with zero extra provider calls.
	postReplay, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "concurrent-retranscribe-key-1",
	})
	if err != nil || !postReplay.SummaryTriggered || postReplay.SummaryStatus != "pending" || sttCalls.Load() != 1 || summaryCalls.Load() != 1 {
		t.Fatalf("post-completion replay mismatch: res=%+v stt=%d summary=%d err=%v", postReplay, sttCalls.Load(), summaryCalls.Load(), err)
	}

	// 2. 6 concurrent GeneratePreMeetingBrief calls with identical IdempotencyKey -> strictly 1 LLM call!
	briefResults := make([]meetingworkspace.PreMeetingBriefResult, workers)
	briefErrs := make([]error, workers)
	startBrief := make(chan struct{})
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startBrief
			briefResults[idx], briefErrs[idx] = svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
				AccountID:        accountID,
				TenantID:         tenantID,
				OwnerActorID:     actorID,
				CalendarSeriesID: seriesID,
				MeetingTitle:     "Concurrent Sync #2",
				IdempotencyKey:   "concurrent-prebrief-key-1",
			})
		}(i)
	}
	close(startBrief)
	wg.Wait()

	if llmCalls.Load() != 1 {
		t.Fatalf("P1-2 VIOLATION: expected strictly 1 PreBrief LLM invocation under concurrent retries, got %d", llmCalls.Load())
	}
	for i := range workers {
		if briefErrs[i] != nil {
			t.Fatalf("concurrent pre-brief worker %d failed: %v", i, briefErrs[i])
		}
		if briefResults[i].ID == "" || briefResults[i].ID != briefResults[0].ID || briefResults[i].Headline != "Single Invocation Brief" {
			t.Fatalf("worker %d brief mismatch: got=%+v want=%+v", i, briefResults[i], briefResults[0])
		}
	}
}

func TestP1_3RetranscribeConcurrentEditAndContinuationReturn409Postgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p1_3"
		accountID = "acc_p1_3"
		actorID   = "act_p1_3"
		roomID    = "room_p1_3"
		meetingA  = "cap_p1_3_edit"
		meetingB  = "cap_p1_3_resume"
		seg0KeyA  = "object_c0000000000000000000000000000001"
		seg0KeyB  = "object_c0000000000000000000000000000002"
		seg1KeyB  = "object_c0000000000000000000000000000003"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingA, "vs_p1_3_a", seg0KeyA, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingB, "vs_p1_3_b", seg0KeyB, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_p1_3_seg1", "dver_p1_3_seg1", seg1KeyB, "audio/wav", "cont.wav")

	// Case A: User commits transcript edit while STT is in-flight -> 409 ErrTranscriptConflict and edit preserved!
	inFlightA := make(chan struct{})
	releaseA := make(chan struct{})
	svcA := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			close(inFlightA)
			<-releaseA
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []meetingworkspace.RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, Text: "STALE_OVERWRITE"}},
			}, nil
		},
	})

	errChA := make(chan error, 1)
	go func() {
		_, err := svcA.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
			AccountID:                accountID,
			TenantID:                 tenantID,
			OwnerActorID:             actorID,
			MeetingID:                meetingA,
			ConfirmReplaceTranscript: true,
			IdempotencyKey:           "p1-3-edit-race-1",
		})
		errChA <- err
	}()
	<-inFlightA
	wsBefore, err := svcA.GetTranscript(ctx, tenantID, actorID, meetingA)
	if err != nil || len(wsBefore.Segments) == 0 {
		t.Fatalf("GetTranscript: %v", err)
	}
	if _, err := svcA.ApplyTranscriptEdit(ctx, tenantID, actorID, meetingA, meetingworkspace.TranscriptEditInput{
		ExpectedVersion: wsBefore.RevisionVersion,
		Operation:       "edit_text",
		SegmentID:       wsBefore.Segments[0].ID,
		Text:            "MANUAL_EDIT_MUST_SURVIVE",
	}); err != nil {
		t.Fatalf("concurrent ApplyTranscriptEdit: %v", err)
	}
	close(releaseA)
	if retErr := <-errChA; !errors.Is(retErr, meetingworkspace.ErrTranscriptConflict) {
		t.Fatalf("expected ErrTranscriptConflict when edit committed during STT, got %v", retErr)
	}
	wsAfterA, err := svcA.GetTranscript(ctx, tenantID, actorID, meetingA)
	if err != nil || !strings.Contains(wsAfterA.RenderedMarkdown, "MANUAL_EDIT_MUST_SURVIVE") || strings.Contains(wsAfterA.RenderedMarkdown, "STALE_OVERWRITE") {
		t.Fatalf("concurrent edit was clobbered! markdown:\n%s", wsAfterA.RenderedMarkdown)
	}

	// Case B: Continuation segment committed while STT is in-flight -> 409 ErrTranscriptConflict and continuation preserved!
	inFlightB := make(chan struct{})
	releaseB := make(chan struct{})
	svcB := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			close(inFlightB)
			<-releaseB
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []meetingworkspace.RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, Text: "STALE_WITHOUT_SEG1"}},
			}, nil
		},
	})
	errChB := make(chan error, 1)
	go func() {
		_, err := svcB.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
			AccountID:                accountID,
			TenantID:                 tenantID,
			OwnerActorID:             actorID,
			MeetingID:                meetingB,
			ConfirmReplaceTranscript: true,
			IdempotencyKey:           "p1-3-resume-race-1",
		})
		errChB <- err
	}()
	<-inFlightB
	if _, err := svcB.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingB,
		IdempotencyKey: "p1-3-cont-during-stt",
		Complete:       true,
		Audio: meetingworkspace.ContinuationAudioMetadata{
			DocumentVersionID: "dver_p1_3_seg1",
			DurationMS:        20_000,
		},
		TranscriptSegments: []meetingworkspace.ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 6000, SpeakerID: "spk_2", Text: "CONTINUATION_MUST_SURVIVE"},
		},
	}); err != nil {
		t.Fatalf("concurrent ResumeMeetingCapture: %v", err)
	}
	close(releaseB)
	if retErr := <-errChB; !errors.Is(retErr, meetingworkspace.ErrTranscriptConflict) {
		t.Fatalf("expected ErrTranscriptConflict when continuation committed during STT, got %v", retErr)
	}
	wsAfterB, err := svcB.GetTranscript(ctx, tenantID, actorID, meetingB)
	if err != nil || !strings.Contains(wsAfterB.RenderedMarkdown, "CONTINUATION_MUST_SURVIVE") || strings.Contains(wsAfterB.RenderedMarkdown, "STALE_WITHOUT_SEG1") {
		t.Fatalf("concurrent continuation was clobbered! markdown:\n%s", wsAfterB.RenderedMarkdown)
	}
}

func TestP1_4RetranscribeStrictFullSegmentCoverageFailClosedPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p1_4"
		accountID = "acc_p1_4"
		actorID   = "act_p1_4"
		roomID    = "room_p1_4"
		meetingID = "cap_p1_4"
		seg0Key   = "object_d0000000000000000000000000000001"
		seg1Key   = "object_d0000000000000000000000000000002"
		seg2Key   = "object_d0000000000000000000000000000003"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingID, "vs_p1_4", seg0Key, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_p1_4_seg1", "dver_p1_4_seg1", seg1Key, "audio/wav", "seg1.wav")
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_p1_4_seg2", "dver_p1_4_seg2", seg2Key, "audio/wav", "seg2.wav")

	var gotRefs []meetingworkspace.RetainedAudioSegmentRef
	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, req meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			gotRefs = append([]meetingworkspace.RetainedAudioSegmentRef(nil), req.AudioSegments...)
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances: []meetingworkspace.RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "Seg 0", CaptureSegmentIndex: 0},
					{StartOffsetMS: 61000, EndOffsetMS: 64000, Text: "Seg 1", CaptureSegmentIndex: 1},
					{StartOffsetMS: 91000, EndOffsetMS: 94000, Text: "Seg 2", CaptureSegmentIndex: 2},
				},
			}, nil
		},
	})

	seg1Res, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "p1-4-seg1",
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_p1_4_seg1", DurationMS: 30_000},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "p1-4-seg2",
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_p1_4_seg2", DurationMS: 20_000},
	}); err != nil {
		t.Fatal(err)
	}

	// All 3 retained -> strictly 3 unique ordered sources [0, 1, 2]!
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "p1-4-all-3",
	}); err != nil {
		t.Fatalf("RetranscribeMeeting all 3: %v", err)
	}
	if len(gotRefs) != 3 ||
		gotRefs[0].SegmentIndex != 0 || gotRefs[0].ObjectKey != seg0Key ||
		gotRefs[1].SegmentIndex != 1 || gotRefs[1].ObjectKey != seg1Key ||
		gotRefs[2].SegmentIndex != 2 || gotRefs[2].ObjectKey != seg2Key {
		t.Fatalf("unexpected strict ordered audio refs: %+v", gotRefs)
	}

	// Mark segment 1 audio deleted -> partial coverage MUST fail closed with ErrAudioNotRetained!
	gotRefs = nil
	if _, err := pool.Exec(ctx, `UPDATE meeting_capture_segments SET audio_deleted_at=now() WHERE id=$1`, seg1Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "p1-4-partial-missing",
	}); !errors.Is(err, meetingworkspace.ErrAudioNotRetained) {
		t.Fatalf("expected ErrAudioNotRetained when segment 1 audio missing, got %v", err)
	}
	if len(gotRefs) != 0 {
		t.Fatalf("STT must not be invoked when segment coverage is incomplete: %+v", gotRefs)
	}
}

func TestP1_6_7_9RetentionPolicySwitchAndResumeGuardsPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID   = "tenant_p1_6"
		accountID  = "acc_p1_6"
		actorID    = "act_p1_6"
		roomID     = "room_p1_6"
		incomplete = "cap_p1_9_incomplete"
		policyCap  = "cap_p1_6_policy"
		objIncomp  = "object_e0000000000000000000000000000001"
		objPolicy  = "object_e0000000000000000000000000000002"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)

	// [P1-9] Finalized capture WITHOUT transcript_document_id MUST reject resume-capture with 409!
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, incomplete, "vs_p1_9", objIncomp, "", "", time.Now().UTC().Add(-10*time.Minute), false)

	// [P1-6] Expired 1d capture that user switches to "forever" via voice.Service.UpdateVoiceSettings.
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $2, '1d')
	`, accountID, tenantID); err != nil {
		t.Fatal(err)
	}
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, policyCap, "vs_p1_6", objPolicy, "", "", time.Now().UTC().Add(-48*time.Hour), true)

	var deleted []string
	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			deleted = append(deleted, key)
			return nil
		},
	})

	// P1-9 check: resume before original document completion fails with ErrMeetingCaptureInProgress.
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      incomplete,
		IdempotencyKey: "p1-9-incomplete-1",
	}); !errors.Is(err, meetingworkspace.ErrMeetingCaptureInProgress) {
		t.Fatalf("P1-9 expected ErrMeetingCaptureInProgress before original transcript doc completes, got %v", err)
	}

	// P1-6 check: switch policy to forever via serialized voice.Service.UpdateVoiceSettings -> sweep deletes 0!
	voiceSvc := voice.New(voice.Deps{Pool: pool})
	forever := "forever"
	if _, err := voiceSvc.UpdateVoiceSettings(ctx, accountID, tenantID, voice.SettingsUpdate{
		AudioRetentionPolicy: &forever,
	}); err != nil {
		t.Fatalf("UpdateVoiceSettings(forever): %v", err)
	}
	report, err := svc.SweepAudioRetentionAt(ctx, time.Now().UTC())
	if err != nil || report.Deleted != 0 || len(deleted) != 0 {
		t.Fatalf("P1-6 expected 0 deletions after switching to forever: report=%+v deleted=%v err=%v", report, deleted, err)
	}

	// P1-7 check: once audio_deleted_at IS NOT NULL, resume-capture MUST fail closed with ErrAudioNotRetained!
	if _, err := pool.Exec(ctx, `UPDATE capture_sessions SET audio_deleted_at=now() WHERE id=$1`, policyCap); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      policyCap,
		IdempotencyKey: "p1-7-after-delete-1",
	}); !errors.Is(err, meetingworkspace.ErrAudioNotRetained) {
		t.Fatalf("P1-7 expected ErrAudioNotRetained when resuming after audio_deleted_at set, got %v", err)
	}
}

func TestP1_10AudioRetention210FailingOldestRowsDoNotStarveNewerDuePostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const tenantID = "tenant_p1_10"
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// Account 1: forever (205 oldest rows that are NOT due).
	seedTenantHumanRoom(t, pool, tenantID, "acc_forever_bulk", "act_forever_bulk", "ForeverUser", "room_forever_bulk")
	// Account 2: 1d (5 old failing rows + 3 newer healthy due rows).
	seedTenantHumanRoom(t, pool, tenantID, "acc_1d_bulk", "act_1d_bulk", "OneDayUser", "room_1d_bulk")
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ('acc_forever_bulk', $1, 'forever'), ('acc_1d_bulk', $1, '1d')
	`, tenantID); err != nil {
		t.Fatal(err)
	}

	// Seed 205 oldest non-due captures (> default LIMIT 200!).
	for i := range 205 {
		cid := fmt.Sprintf("cap_old_forever_%03d", i)
		key := fmt.Sprintf("object_%032x", i+1)
		seedFinalizedCapture(t, pool, tenantID, "room_forever_bulk", "act_forever_bulk", cid, "vs_"+cid, key, "", "", now.Add(-time.Duration(500-i)*time.Hour), true)
	}

	// Seed 5 old failing 1d captures.
	failingKeys := make(map[string]bool)
	for i := range 5 {
		cid := fmt.Sprintf("cap_old_fail_%02d", i)
		key := fmt.Sprintf("object_f0%030x", i+1)
		failingKeys[key] = true
		seedFinalizedCapture(t, pool, tenantID, "room_1d_bulk", "act_1d_bulk", cid, "vs_"+cid, key, "", "", now.Add(-time.Duration(100-i)*time.Hour), true)
	}

	// Seed 3 newer healthy due 1d captures.
	healthyKeys := make(map[string]bool)
	for i := range 3 {
		cid := fmt.Sprintf("cap_new_healthy_%02d", i)
		key := fmt.Sprintf("object_a0%030x", i+1)
		healthyKeys[key] = true
		seedFinalizedCapture(t, pool, tenantID, "room_1d_bulk", "act_1d_bulk", cid, "vs_"+cid, key, "", "", now.Add(-time.Duration(30-i)*time.Hour), true)
	}

	var mu sync.Mutex
	deletedHealthy := 0
	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			defer mu.Unlock()
			if failingKeys[key] {
				return errors.New("simulated persistent I/O error")
			}
			if healthyKeys[key] {
				deletedHealthy++
			}
			return nil
		},
	})

	// First sweep MUST NOT be starved by 205 older forever rows OR 5 older failing rows!
	report, sweepErr := svc.SweepAudioRetentionAt(ctx, now)
	if sweepErr == nil {
		t.Fatalf("expected non-nil error due to 5 failing rows, got nil (report=%+v)", report)
	}
	if report.Deleted != 3 || report.Failed != 5 || deletedHealthy != 3 {
		t.Fatalf("P1-10 STARVATION DETECTED: expected Deleted=3 Failed=5 deletedHealthy=3, got report=%+v deletedHealthy=%d", report, deletedHealthy)
	}

	// Seed 1 MORE newly-due healthy capture and sweep 5 minutes later (while the 5 failing
	// rows are in exponential retry backoff): healthy capture deletes with Failed=0!
	extraKey := "object_a0ffffffffffffffffffffffffffffff"
	healthyKeys[extraKey] = true
	seedFinalizedCapture(t, pool, tenantID, "room_1d_bulk", "act_1d_bulk", "cap_new_healthy_extra", "vs_extra", extraKey, "", "", now.Add(-25*time.Hour), true)

	report2, sweepErr2 := svc.SweepAudioRetentionAt(ctx, now.Add(5*time.Minute))
	if sweepErr2 != nil || report2.Deleted != 1 || report2.Failed != 0 {
		t.Fatalf("P1-10 backoff rotation failed: expected Deleted=1 Failed=0 err=nil, got report=%+v err=%v", report2, sweepErr2)
	}
}

func TestP2_1PartialMultiObjectDeletionAndCancelPersistencePostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p2_1"
		accountID = "acc_p2_1"
		actorID   = "act_p2_1"
		roomID    = "room_p2_1"
		meetingID = "cap_p2_1_multi"
		seg0Key   = "object_10000000000000000000000000000001"
		seg1Key   = "object_10000000000000000000000000000002"
	)
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	if _, err := pool.Exec(ctx, `
		INSERT INTO voice_settings(account_id, tenant_id, audio_retention_policy)
		VALUES ($1, $2, '1d')
	`, accountID, tenantID); err != nil {
		t.Fatal(err)
	}
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingID, "vs_p2_1", seg0Key, "", "", now.Add(-48*time.Hour), true)
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_p2_1_seg1", "dver_p2_1_seg1", seg1Key, "audio/wav", "seg1.wav")

	var (
		mu                    sync.Mutex
		deleteAttempts        = make(map[string]int)
		failSeg1              = true
		sweepCtx, cancelSweep = context.WithCancel(ctx)
	)
	defer cancelSweep()

	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		DeleteAudioObject: func(_ context.Context, key string) error {
			mu.Lock()
			deleteAttempts[key]++
			shouldFail := key == seg1Key && failSeg1
			mu.Unlock()
			if shouldFail {
				// Simulate caller cancellation right as object 2 fails!
				cancelSweep()
				return errors.New("simulated EIO on second object during shutdown")
			}
			return nil
		},
	})

	// Attach finalized continuation segment 1 and backdate its ended_at so the capture is expired (>1d).
	seg1Res, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "p2-1-resume",
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_p2_1_seg1", DurationMS: 30_000},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		UPDATE meeting_capture_segments SET ended_at=$2, updated_at=$2 WHERE id=$1
	`, seg1Res.Segment.SegmentID, now.Add(-30*time.Hour)); err != nil {
		t.Fatal(err)
	}

	// Sweep 1: seg0 deletes, seg1 fails AND caller context cancels!
	report1, sweepErr1 := svc.SweepAudioRetentionAt(sweepCtx, now)
	if sweepErr1 == nil || report1.Deleted != 0 || report1.Failed != 1 {
		t.Fatalf("expected partial failure report Deleted=0 Failed=1, got %+v err=%v", report1, sweepErr1)
	}

	// Verify detached persistence recorded the failure AND partial deletion progress accurately!
	status1, err := svc.GetAudioRetentionStatus(ctx, tenantID, actorID, meetingID)
	if err != nil {
		t.Fatalf("GetAudioRetentionStatus after partial failure: %v", err)
	}
	if status1.AudioDeletedAt != nil || !status1.AudioRetained ||
		status1.AudioDeletionFailedAt == nil || status1.AudioDeletionAttempts != 1 ||
		!strings.Contains(status1.AudioDeletionLastError, "simulated EIO") {
		t.Fatalf("P2-1 failure metadata was not persisted on cancel: %+v", status1)
	}
	if status1.SegmentCount != 2 || status1.RetainedSegmentCount != 1 {
		t.Fatalf("P2-1 expected SegmentCount=2 RetainedSegmentCount=1 after partial delete, got %+v", status1)
	}

	// Retry after backoff with healthy deleter: seg0 MUST NOT be re-deleted; seg1 succeeds!
	mu.Lock()
	failSeg1 = false
	mu.Unlock()
	report2, sweepErr2 := svc.SweepAudioRetentionAt(ctx, now.Add(2*time.Hour))
	if sweepErr2 != nil || report2.Deleted != 1 || report2.Failed != 0 {
		t.Fatalf("P2-1 retry sweep failed: report=%+v err=%v", report2, sweepErr2)
	}
	mu.Lock()
	seg0Calls := deleteAttempts[seg0Key]
	seg1Calls := deleteAttempts[seg1Key]
	mu.Unlock()
	if seg0Calls != 1 || seg1Calls != 2 {
		t.Fatalf("expected seg0 deleted once and seg1 retried once (calls seg0=%d seg1=%d)", seg0Calls, seg1Calls)
	}
	status2, err := svc.GetAudioRetentionStatus(ctx, tenantID, actorID, meetingID)
	if err != nil {
		t.Fatal(err)
	}
	if status2.AudioDeletedAt == nil || status2.AudioRetained || status2.RetainedSegmentCount != 0 || status2.AudioDeletionLastError != "" {
		t.Fatalf("expected full deletion after retry: %+v", status2)
	}
}

func TestP2_3AndP2_4DuplicateWindowsPriorEditorOverlayAndReplayFlagsPostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p2_34"
		roomID    = "room_p2_34"
		meetingID = "cap_p2_34"
		seg0Key   = "object_20000000000000000000000000000001"
		seg1Key   = "object_20000000000000000000000000000002"
	)
	seedTenantHumanRoom(t, pool, tenantID, "acc_alice_34", "act_alice_34", "Alice", roomID)
	seedTenantHumanRoom(t, pool, tenantID, "acc_bob_34", "act_bob_34", "Bob", "room_bob_private_34")
	if _, err := pool.Exec(ctx, `
		INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id)
		VALUES ($1, $2, 'act_bob_34', 'member', 'act_alice_34')
	`, roomID, tenantID); err != nil {
		t.Fatal(err)
	}
	seedFinalizedCapture(t, pool, tenantID, roomID, "act_alice_34", meetingID, "vs_p2_34", seg0Key, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedAudioDocVersion(t, pool, tenantID, "act_alice_34", "doc_p2_34_seg1", "dver_p2_34_seg1", seg1Key, "audio/wav", "seg1.wav")

	var summaryTriggers atomic.Int32
	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			summaryTriggers.Add(1)
			return "pending", nil
		},
		RetranscribeAudio: func(_ context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []meetingworkspace.RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "Retranscribed line."}},
			}, nil
		},
	})

	// [P2-4] Bob edits segment 0 BEFORE Alice resumes capture, creating Bob's revision v1.
	bobWS0, err := svc.GetTranscript(ctx, tenantID, "act_bob_34", meetingID)
	if err != nil || len(bobWS0.Segments) != 1 {
		t.Fatalf("Bob initial GetTranscript: %+v err=%v", bobWS0, err)
	}
	if _, err := svc.ApplyTranscriptEdit(ctx, tenantID, "act_bob_34", meetingID, meetingworkspace.TranscriptEditInput{
		ExpectedVersion: bobWS0.RevisionVersion,
		Operation:       "edit_text",
		SegmentID:       bobWS0.Segments[0].ID,
		Text:            "Bob edited segment 0 text.",
	}); err != nil {
		t.Fatalf("Bob edit segment 0: %v", err)
	}

	// [P2-3 & P2-6] Alice resumes capture with 3 IDENTICAL [1000, 2000] windows in one continuation!
	resumeInput := meetingworkspace.ResumeCaptureInput{
		AccountID:      "acc_alice_34",
		TenantID:       tenantID,
		OwnerActorID:   "act_alice_34",
		MeetingID:      meetingID,
		IdempotencyKey: "p2-3-triple-window-1",
		Complete:       true,
		Audio: meetingworkspace.ContinuationAudioMetadata{
			DocumentVersionID: "dver_p2_34_seg1",
			DurationMS:        30_000,
		},
		TranscriptSegments: []meetingworkspace.ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: "spk_1", Text: "Window one exact timestamp."},
			{StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: "spk_1", Text: "Window two exact timestamp."},
			{StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: "spk_1", Text: "Window three exact timestamp."},
		},
	}
	res1, err := svc.ResumeMeetingCapture(ctx, resumeInput)
	if err != nil {
		t.Fatalf("ResumeMeetingCapture triple identical windows: %v", err)
	}
	if res1.MergedTranscriptSegments != 3 || !res1.SummaryRefreshTriggered {
		t.Fatalf("P2-3/P2-6 expected 3 merged segments and SummaryRefreshTriggered=true, got %+v", res1)
	}

	// [P2-6] Idempotent replay MUST preserve SummaryRefreshTriggered == true without re-triggering!
	res1Replay, err := svc.ResumeMeetingCapture(ctx, resumeInput)
	if err != nil || !res1Replay.SummaryRefreshTriggered || res1Replay.Segment.SegmentID != res1.Segment.SegmentID || summaryTriggers.Load() != 1 {
		t.Fatalf("P2-6 replay omitted summary flag or double-triggered: replay=%+v triggers=%d err=%v", res1Replay, summaryTriggers.Load(), err)
	}

	// Verify all 3 identical windows persisted in voice_transcript_segments with unmodified [61000, 62000] timing!
	var identicalCount int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM voice_transcript_segments
		WHERE capture_session_id=$1 AND capture_segment_id=$2 AND start_offset_ms=61000 AND end_offset_ms=62000
	`, meetingID, res1.Segment.SegmentID).Scan(&identicalCount); err != nil || identicalCount != 3 {
		t.Fatalf("P2-3 expected all 3 identical windows persisted with exact unmodified [61000,62000] timing, got %d err=%v", identicalCount, err)
	}

	// [P2-4] Bob (prior editor!) calls GetTranscript -> MUST see his segment-0 edit PLUS all 3 continuation lines overlaid!
	bobWS1, err := svc.GetTranscript(ctx, tenantID, "act_bob_34", meetingID)
	if err != nil {
		t.Fatalf("Bob GetTranscript after Alice resume: %v", err)
	}
	if len(bobWS1.Segments) != 4 {
		t.Fatalf("P2-4 expected Bob to see 4 segments (1 edited + 3 overlaid continuations), got %d: %+v", len(bobWS1.Segments), bobWS1.Segments)
	}
	if bobWS1.Segments[0].Text != "Bob edited segment 0 text." ||
		!strings.Contains(bobWS1.RenderedMarkdown, "Window one exact timestamp.") ||
		!strings.Contains(bobWS1.RenderedMarkdown, "Window three exact timestamp.") {
		t.Fatalf("P2-4 Bob transcript missing edit or overlaid continuations:\n%s", bobWS1.RenderedMarkdown)
	}

	// [P2-2] Bob attempting to merge segment 0 (spk_1) + continuation segment 1 (spk_1) MUST fail!
	if _, err := svc.ApplyTranscriptEdit(ctx, tenantID, "act_bob_34", meetingID, meetingworkspace.TranscriptEditInput{
		ExpectedVersion: bobWS1.RevisionVersion,
		Operation:       "merge_segments",
		SegmentIDs:      []string{bobWS1.Segments[0].ID, bobWS1.Segments[1].ID},
	}); !errors.Is(err, meetingworkspace.ErrInvalidTranscriptEdit) {
		t.Fatalf("P2-2 expected ErrInvalidTranscriptEdit on cross-segment merge in DB, got %v", err)
	}

	// [P2-6] Retranscribe replay MUST also preserve SummaryTriggered & SummaryStatus!
	retInput := meetingworkspace.RetranscribeMeetingInput{
		AccountID:                "acc_alice_34",
		TenantID:                 tenantID,
		OwnerActorID:             "act_alice_34",
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "p2-6-retranscribe-replay",
	}
	ret1, err := svc.RetranscribeMeeting(ctx, retInput)
	if err != nil || !ret1.SummaryTriggered || ret1.SummaryStatus != "pending" {
		t.Fatalf("RetranscribeMeeting initial: %+v err=%v", ret1, err)
	}
	retReplay, err := svc.RetranscribeMeeting(ctx, retInput)
	if err != nil || !retReplay.SummaryTriggered || retReplay.SummaryStatus != "pending" || summaryTriggers.Load() != 2 {
		t.Fatalf("P2-6 retranscribe replay lost summary flags: replay=%+v triggers=%d err=%v", retReplay, summaryTriggers.Load(), err)
	}
}

func TestP2_7_8_9PreBriefHashSkipCacheSeriesInheritanceAndGuardedRestorePostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_p2_789"
		accountID = "acc_p2_789"
		actorID   = "act_p2_789"
		roomID    = "room_p2_789"
		meetingID = "cap_p2_789"
		seriesA   = "series_inherit_a"
		seriesB   = "series_override_b"
		seriesC   = "series_concurrent_c"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingID, "vs_p2_789", "", seriesA, `{"title":"Series Inheritance Test","sections":[{"key":"action_items","heading":"\u884c\u52a8\u9879","bullets":["Verify localized extraction"]}]}`, time.Now().UTC().Add(-2*time.Hour), true)

	svc := meetingworkspace.New(meetingworkspace.Config{Pool: pool})

	// [P2-8] Configure series default for seriesA WITHOUT any meeting_summary_configs row!
	if _, err := svc.PutSeriesDefault(ctx, tenantID, actorID, seriesA, "decisions_actions", "concise", ""); err != nil {
		t.Fatal(err)
	}
	// Verify BOTH PrepareWebSummaryRegenerateOptions AND ResolveQuickNotesContext inherit decisions_actions + concise!
	prep, err := svc.PrepareWebSummaryRegenerateOptions(ctx, tenantID, actorID, meetingID, "", "", "")
	if err != nil || prep.TemplateID != "decisions_actions" || prep.LengthMode != meetingworkspace.LengthModeConcise {
		t.Fatalf("P2-8 PrepareWebSummaryRegenerateOptions failed to inherit capture.calendar_series_id: prep=%+v err=%v", prep, err)
	}
	qnCtx, err := svc.ResolveQuickNotesContext(ctx, tenantID, actorID, meetingID)
	if err != nil || qnCtx.Template.ID != "decisions_actions" || qnCtx.LengthMode != meetingworkspace.LengthModeConcise {
		t.Fatalf("P2-8 ResolveQuickNotesContext failed to inherit capture.calendar_series_id without config row: tpl=%q len=%q err=%v", qnCtx.Template.ID, qnCtx.LengthMode, err)
	}

	// [P2-9] PrepareWebSummaryRegenerateOptions performs ZERO DB writes (so a failed
	// Memory enqueue never mutates capture_sessions.calendar_series_id or summary config);
	// ConfirmWebSummaryConfig commits both atomically on pending, and out-of-order
	// older confirms NEVER clobber a newer series.
	prepB, err := svc.PrepareWebSummaryRegenerateOptions(ctx, tenantID, actorID, meetingID, "one_on_one", "detailed", seriesB)
	if err != nil {
		t.Fatal(err)
	}
	var curSeries string
	if err := pool.QueryRow(ctx, `SELECT COALESCE(calendar_series_id, '') FROM capture_sessions WHERE id=$1`, meetingID).Scan(&curSeries); err != nil || curSeries != seriesA {
		t.Fatalf("P2-9 expected capture.calendar_series_id=%q unchanged after read-only prepare, got %q err=%v", seriesA, curSeries, err)
	}
	newerAt := time.Now().UTC().Truncate(time.Microsecond)
	if _, err := svc.ConfirmWebSummaryConfig(ctx, tenantID, actorID, meetingID, prepB, &newerAt); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT COALESCE(calendar_series_id, '') FROM capture_sessions WHERE id=$1`, meetingID).Scan(&curSeries); err != nil || curSeries != seriesB {
		t.Fatalf("expected capture.calendar_series_id=%q after confirm, got %q err=%v", seriesB, curSeries, err)
	}

	// Stale out-of-order confirm MUST NOT clobber a concurrent SetMeetingSeries change!
	if _, err := svc.SetMeetingSeries(ctx, tenantID, actorID, meetingID, seriesC); err != nil {
		t.Fatal(err)
	}
	olderAt := newerAt.Add(-30 * time.Second)
	prepStale, err := svc.PrepareWebSummaryRegenerateOptions(ctx, tenantID, actorID, meetingID, "one_on_one", "detailed", seriesA)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ConfirmWebSummaryConfig(ctx, tenantID, actorID, meetingID, prepStale, &olderAt); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, `SELECT COALESCE(calendar_series_id, '') FROM capture_sessions WHERE id=$1`, meetingID).Scan(&curSeries); err != nil || curSeries != seriesC {
		t.Fatalf("P2-9 stale out-of-order confirm clobbered concurrent SetMeetingSeries: got %q want %q", curSeries, seriesC)
	}

	// [P2-7] Pre-brief hash includes scheduled_for & output_language, and skipped/no-history results persist & hit cache!
	t1 := time.Date(2026, 12, 29, 10, 0, 0, 0, time.UTC)
	t2 := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	b1, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        accountID,
		TenantID:         tenantID,
		OwnerActorID:     actorID,
		CalendarSeriesID: seriesC,
		ScheduledFor:     &t1,
		OutputLanguage:   "en",
		IdempotencyKey:   "p2-7-hash-key",
	})
	if err != nil {
		t.Fatal(err)
	}
	// Verify [P2-10] localized action item extracted from seriesC meeting!
	if len(b1.OpenActionItems) == 0 || b1.OpenActionItems[0].Content != "Verify localized extraction" {
		t.Fatalf("P2-10 expected localized structured action item in brief, got %+v", b1.OpenActionItems)
	}
	// Changing scheduled_for with same idempotency key MUST return ErrIdempotencyConflict!
	if _, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        accountID,
		TenantID:         tenantID,
		OwnerActorID:     actorID,
		CalendarSeriesID: seriesC,
		ScheduledFor:     &t2,
		OutputLanguage:   "en",
		IdempotencyKey:   "p2-7-hash-key",
	}); !errors.Is(err, meetingworkspace.ErrIdempotencyConflict) {
		t.Fatalf("P2-7 expected ErrIdempotencyConflict when scheduled_for changed, got %v", err)
	}
	// Changing output_language with same idempotency key MUST return ErrIdempotencyConflict!
	if _, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        accountID,
		TenantID:         tenantID,
		OwnerActorID:     actorID,
		CalendarSeriesID: seriesC,
		ScheduledFor:     &t1,
		OutputLanguage:   "zh-CN",
		IdempotencyKey:   "p2-7-hash-key",
	}); !errors.Is(err, meetingworkspace.ErrIdempotencyConflict) {
		t.Fatalf("P2-7 expected ErrIdempotencyConflict when output_language changed, got %v", err)
	}

	// No-history brief MUST skip LLM synthesis, persist, and hit cache on subsequent non-forced call!
	noHist1, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        accountID,
		TenantID:         tenantID,
		OwnerActorID:     actorID,
		CalendarSeriesID: "series_with_zero_history",
		ScheduledFor:     &t1,
		TriggerKind:      "scheduled",
	})
	if err != nil || noHist1.ID == "" || noHist1.GenerationMode != "deterministic" || len(noHist1.SourceMeetingIDs) != 0 {
		t.Fatalf("expected persisted deterministic no-history brief, got %+v err=%v", noHist1, err)
	}
	noHist2, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        accountID,
		TenantID:         tenantID,
		OwnerActorID:     actorID,
		CalendarSeriesID: "series_with_zero_history",
		ScheduledFor:     &t1,
		TriggerKind:      "scheduled",
	})
	if err != nil || noHist2.ID != noHist1.ID {
		t.Fatalf("P2-7 expected no-history brief to hit persisted cache (id1=%s id2=%s err=%v)", noHist1.ID, noHist2.ID, err)
	}

	// Scheduled skip when auto_prepare_meeting_briefs=false MUST also persist and hit cache!
	disable := false
	if _, err := svc.UpdatePreferences(ctx, tenantID, actorID, meetingworkspace.UpdatePreferencesInput{
		AutoPrepareMeetingBriefs: &disable,
	}); err != nil {
		t.Fatal(err)
	}
	skip1, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        accountID,
		TenantID:         tenantID,
		OwnerActorID:     actorID,
		CalendarSeriesID: seriesC,
		ScheduledFor:     &t2,
		TriggerKind:      "scheduled",
	})
	if err != nil || !skip1.Skipped || skip1.SkipReason != "auto_prepare_disabled" || skip1.ID == "" {
		t.Fatalf("expected persisted scheduled skip, got %+v err=%v", skip1, err)
	}
	skip2, err := svc.GeneratePreMeetingBrief(ctx, meetingworkspace.GeneratePreBriefInput{
		AccountID:        accountID,
		TenantID:         tenantID,
		OwnerActorID:     actorID,
		CalendarSeriesID: seriesC,
		ScheduledFor:     &t2,
		TriggerKind:      "scheduled",
	})
	if err != nil || skip2.ID != skip1.ID || !skip2.Skipped {
		t.Fatalf("P2-7 expected scheduled skip to hit persisted cache (id1=%s id2=%s err=%v)", skip1.ID, skip2.ID, err)
	}
}

func TestR3_P1_1AtomicIdempotencyCompletionNeverStucksOnPostCommitFailurePostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_r3_p1_1"
		accountID = "acc_r3_p1_1"
		actorID   = "act_r3_p1_1"
		roomID    = "room_r3_p1_1"
		meetingA  = "cap_r3_p1_1_sumfail"
		meetingB  = "cap_r3_p1_1_updfail"
		meetingC  = "cap_r3_p1_1_resume"
		seg0KeyA  = "object_31000000000000000000000000000001"
		seg0KeyB  = "object_31000000000000000000000000000002"
		seg0KeyC  = "object_31000000000000000000000000000003"
		seg1KeyC  = "object_31000000000000000000000000000004"
		seg2KeyC  = "object_31000000000000000000000000000005"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingA, "vs_r3_p1_1a", seg0KeyA, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingB, "vs_r3_p1_1b", seg0KeyB, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingC, "vs_r3_p1_1c", seg0KeyC, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_r3_c1", "dver_r3_c1", seg1KeyC, "audio/wav", "c1.wav")
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_r3_c2", "dver_r3_c2", seg2KeyC, "audio/wav", "c2.wav")

	assertReplayCompleted := func(op, key string) {
		t.Helper()
		var state string
		var bodyLen int
		if err := pool.QueryRow(ctx, `
			SELECT state, octet_length(response_body)
			FROM public.command_replays
			WHERE scope=$1 AND operation=$2 AND key=$3
		`, "account:"+accountID, op, key).Scan(&state, &bodyLen); err != nil {
			t.Fatalf("read command_replays (%s/%s): %v", op, key, err)
		}
		if state != "completed" || bodyLen == 0 {
			t.Fatalf("P1-1 VIOLATION: command_replays (%s/%s) state=%q bodyLen=%d, want completed + non-empty body", op, key, state, bodyLen)
		}
	}

	// Subcase A: Post-commit TriggerSummaryRefresh FAILS -> command_replays is ALREADY
	// completed atomically with the transcript commit, and retry replays cleanly without hanging!
	var sttCallsA atomic.Int32
	svcA := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCallsA.Add(1)
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []meetingworkspace.RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, Text: "Committed despite summary failure."}},
			}, nil
		},
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			return "", errors.New("memory service 503 unavailable")
		},
	})
	const keyA = "r3-p1-1-summary-fail-01"
	resA1, err := svcA.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingA,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           keyA,
	})
	if err != nil || resA1.RetranscribeCount != 1 || resA1.SummaryTriggered {
		t.Fatalf("Subcase A initial retranscribe unexpected: res=%+v err=%v", resA1, err)
	}
	assertReplayCompleted("retranscribeMeeting:"+meetingA, keyA)

	retryCtxA, cancelA := context.WithTimeout(ctx, 2*time.Second)
	defer cancelA()
	resA2, err := svcA.RetranscribeMeeting(retryCtxA, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingA,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           keyA,
	})
	if err != nil || resA2.RevisionVersion != resA1.RevisionVersion || resA2.RetranscribeCount != 1 || sttCallsA.Load() != 1 {
		t.Fatalf("Subcase A same-key retry failed or double-invoked STT: res=%+v sttCalls=%d err=%v", resA2, sttCallsA.Load(), err)
	}

	// Subcase B: Post-commit TriggerSummaryRefresh SUCCEEDS, but the best-effort
	// post-commit replay metadata UPDATE fails (simulated DB blip/timeout) ->
	// command_replays is ALREADY completed atomically with the transcript commit,
	// NEVER stuck in state='reserved', and same-key retries succeed immediately!
	var sttCallsB atomic.Int32
	var updateHookCallsB atomic.Int32
	svcB := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, _ meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCallsB.Add(1)
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances:  []meetingworkspace.RetranscribedUtterance{{StartOffsetMS: 1000, EndOffsetMS: 5000, Text: "Committed despite replay update failure."}},
			}, nil
		},
		TriggerSummaryRefresh: func(_ context.Context, _, _, _ string) (string, error) {
			return "pending", nil
		},
	})
	meetingworkspace.SetUpdateCompletedReplayBodyHookForTest(svcB, func(_ context.Context, _, _, _ string, _ []byte) error {
		updateHookCallsB.Add(1)
		return errors.New("simulated post-commit DB timeout")
	})

	const keyB = "r3-p1-1-post-update-fail-01"
	resB1, err := svcB.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingB,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           keyB,
	})
	if err != nil || resB1.RetranscribeCount != 1 || !resB1.SummaryTriggered || resB1.SummaryStatus != "pending" || updateHookCallsB.Load() != 1 {
		t.Fatalf("Subcase B initial retranscribe unexpected: res=%+v hookCalls=%d err=%v", resB1, updateHookCallsB.Load(), err)
	}
	assertReplayCompleted("retranscribeMeeting:"+meetingB, keyB)

	retryCtxB, cancelB := context.WithTimeout(ctx, 2*time.Second)
	defer cancelB()
	resB2, err := svcB.RetranscribeMeeting(retryCtxB, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingB,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           keyB,
	})
	if err != nil || resB2.RevisionVersion != resB1.RevisionVersion || resB2.RetranscribeCount != 1 || sttCallsB.Load() != 1 {
		t.Fatalf("Subcase B same-key retry blocked or failed after post-commit update error: res=%+v sttCalls=%d err=%v", resB2, sttCallsB.Load(), err)
	}

	// Subcase C: ResumeMeetingCapture(Complete:true) AND CompleteResumedCaptureSegment
	// MUST likewise never leave command_replays stuck when post-commit metadata update fails!
	const keyC1 = "r3-p1-1-resume-complete-fail-01"
	const keyC2Start = "r3-p1-1-resume-start-02"
	const keyC2Complete = "r3-p1-1-complete-seg-fail-02"
	resC1, err := svcB.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingC,
		IdempotencyKey: keyC1,
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r3_c1", DurationMS: 15_000},
		TranscriptSegments: []meetingworkspace.ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "Resume segment 1 atomic."},
		},
	})
	if err != nil || !resC1.SummaryRefreshTriggered {
		t.Fatalf("Subcase C1 resume complete failed: res=%+v err=%v", resC1, err)
	}
	assertReplayCompleted("resumeMeetingCapture:"+meetingC, keyC1)
	retryCtxC1, cancelC1 := context.WithTimeout(ctx, 2*time.Second)
	defer cancelC1()
	resC1Replay, err := svcB.ResumeMeetingCapture(retryCtxC1, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingC,
		IdempotencyKey: keyC1,
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r3_c1", DurationMS: 15_000},
		TranscriptSegments: []meetingworkspace.ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 5000, SpeakerID: "spk_1", Text: "Resume segment 1 atomic."},
		},
	})
	if err != nil || resC1Replay.Segment.SegmentID != resC1.Segment.SegmentID {
		t.Fatalf("Subcase C1 replay failed: got=%+v err=%v", resC1Replay, err)
	}

	resC2Start, err := svcB.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingC,
		IdempotencyKey: keyC2Start,
	})
	if err != nil {
		t.Fatalf("Subcase C2 start failed: %v", err)
	}
	resC2Comp, err := svcB.CompleteResumedCaptureSegment(ctx, meetingworkspace.CompleteResumedSegmentInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingC,
		SegmentID:      resC2Start.Segment.SegmentID,
		IdempotencyKey: keyC2Complete,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r3_c2", DurationMS: 20_000},
		TranscriptSegments: []meetingworkspace.ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 6000, SpeakerID: "spk_2", Text: "Resume segment 2 atomic."},
		},
	})
	if err != nil || !resC2Comp.SummaryRefreshTriggered {
		t.Fatalf("Subcase C2 complete failed: res=%+v err=%v", resC2Comp, err)
	}
	assertReplayCompleted("completeResumedCaptureSegment:"+meetingC+":"+resC2Start.Segment.SegmentID, keyC2Complete)
	retryCtxC2, cancelC2 := context.WithTimeout(ctx, 2*time.Second)
	defer cancelC2()
	resC2Replay, err := svcB.CompleteResumedCaptureSegment(retryCtxC2, meetingworkspace.CompleteResumedSegmentInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingC,
		SegmentID:      resC2Start.Segment.SegmentID,
		IdempotencyKey: keyC2Complete,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r3_c2", DurationMS: 20_000},
		TranscriptSegments: []meetingworkspace.ContinuationTranscriptUtterance{
			{StartOffsetMS: 1000, EndOffsetMS: 6000, SpeakerID: "spk_2", Text: "Resume segment 2 atomic."},
		},
	})
	if err != nil || resC2Replay.Segment.SegmentID != resC2Comp.Segment.SegmentID {
		t.Fatalf("Subcase C2 replay failed: got=%+v err=%v", resC2Replay, err)
	}
}

func TestR3_P1_2RetranscribeStrictContiguousSegmentCoveragePostgres(t *testing.T) {
	pool, _ := openMeetingLifecycleTestPool(t)
	ctx := t.Context()

	const (
		tenantID  = "tenant_r3_p1_2"
		accountID = "acc_r3_p1_2"
		actorID   = "act_r3_p1_2"
		roomID    = "room_r3_p1_2"
		meetingID = "cap_r3_p1_2"
		seg0Key   = "object_32000000000000000000000000000001"
		seg1Key   = "object_32000000000000000000000000000002"
		seg2Key   = "object_32000000000000000000000000000003"
		seg3Key   = "object_32000000000000000000000000000004"
	)
	seedTenantHumanRoom(t, pool, tenantID, accountID, actorID, "Alice", roomID)
	seedFinalizedCapture(t, pool, tenantID, roomID, actorID, meetingID, "vs_r3_p1_2", seg0Key, "", "", time.Now().UTC().Add(-2*time.Hour), true)
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_r3_s1", "dver_r3_s1", seg1Key, "audio/wav", "s1.wav")
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_r3_s2", "dver_r3_s2", seg2Key, "audio/wav", "s2.wav")
	seedAudioDocVersion(t, pool, tenantID, actorID, "doc_r3_s3", "dver_r3_s3", seg3Key, "audio/wav", "s3.wav")

	var sttCalls atomic.Int32
	var gotSegmentIndexes []int
	svc := meetingworkspace.New(meetingworkspace.Config{
		Pool: pool,
		RetranscribeAudio: func(_ context.Context, req meetingworkspace.RetranscribeAudioRequest) (meetingworkspace.RetranscribeAudioResult, error) {
			sttCalls.Add(1)
			gotSegmentIndexes = make([]int, 0, len(req.AudioSegments))
			for _, ref := range req.AudioSegments {
				gotSegmentIndexes = append(gotSegmentIndexes, ref.SegmentIndex)
			}
			return meetingworkspace.RetranscribeAudioResult{
				STTProvider: "local",
				Utterances: []meetingworkspace.RetranscribedUtterance{
					{StartOffsetMS: 1000, EndOffsetMS: 4000, Text: "VALID_CONTIGUOUS_0", CaptureSegmentIndex: 0},
					{StartOffsetMS: 61000, EndOffsetMS: 64000, Text: "VALID_CONTIGUOUS_1", CaptureSegmentIndex: 1},
					{StartOffsetMS: 91000, EndOffsetMS: 94000, Text: "VALID_CONTIGUOUS_2", CaptureSegmentIndex: 2},
				},
			}, nil
		},
	})

	// 1. Append valid contiguous segments 1 and 2 -> Retranscribe across 0, 1, 2 SUCCEEDS!
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "r3-p1-2-seg1",
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r3_s1", DurationMS: 30_000},
	}); err != nil {
		t.Fatal(err)
	}
	seg2Res, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "r3-p1-2-seg2",
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r3_s2", DurationMS: 30_000},
	})
	if err != nil {
		t.Fatal(err)
	}

	okRes, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "r3-p1-2-valid-012",
	})
	if err != nil || okRes.RetranscribeCount != 1 || sttCalls.Load() != 1 ||
		len(gotSegmentIndexes) != 3 || gotSegmentIndexes[0] != 0 || gotSegmentIndexes[1] != 1 || gotSegmentIndexes[2] != 2 {
		t.Fatalf("contiguous 0,1,2 retranscribe failed: res=%+v indexes=%v stt=%d err=%v", okRes, gotSegmentIndexes, sttCalls.Load(), err)
	}
	revBeforeFail := okRes.RevisionVersion

	// 2. Mark continuation segment 2 as status='failed' -> Retranscribe MUST fail closed
	// with ErrAudioNotRetained (409 AUDIO_NOT_RETAINED), 0 extra STT calls, transcript untouched!
	if _, err := pool.Exec(ctx, `
		UPDATE public.meeting_capture_segments SET status='failed' WHERE id=$1
	`, seg2Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "r3-p1-2-failed-seg2",
	}); !errors.Is(err, meetingworkspace.ErrAudioNotRetained) {
		t.Fatalf("P1-2 VIOLATION: expected ErrAudioNotRetained when continuation segment is failed, got %v", err)
	}
	if sttCalls.Load() != 1 {
		t.Fatalf("STT must NOT run when a continuation segment is failed (calls=%d)", sttCalls.Load())
	}

	// 3. Create non-contiguous gap [1, 3] (missing segment 2): restore seg2 as finalized,
	// append seg3, then delete seg2 so only segment_index 1 and 3 exist -> MUST fail closed
	// with ErrAudioNotRetained (409 AUDIO_NOT_RETAINED), 0 extra STT calls!
	if _, err := pool.Exec(ctx, `
		UPDATE public.meeting_capture_segments SET status='finalized' WHERE id=$1
	`, seg2Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ResumeMeetingCapture(ctx, meetingworkspace.ResumeCaptureInput{
		AccountID:      accountID,
		TenantID:       tenantID,
		OwnerActorID:   actorID,
		MeetingID:      meetingID,
		IdempotencyKey: "r3-p1-2-seg3",
		Complete:       true,
		Audio:          meetingworkspace.ContinuationAudioMetadata{DocumentVersionID: "dver_r3_s3", DurationMS: 20_000},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		DELETE FROM public.meeting_capture_segments WHERE id=$1
	`, seg2Res.Segment.SegmentID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RetranscribeMeeting(ctx, meetingworkspace.RetranscribeMeetingInput{
		AccountID:                accountID,
		TenantID:                 tenantID,
		OwnerActorID:             actorID,
		MeetingID:                meetingID,
		ConfirmReplaceTranscript: true,
		IdempotencyKey:           "r3-p1-2-gap-1-3",
	}); !errors.Is(err, meetingworkspace.ErrAudioNotRetained) {
		t.Fatalf("P1-2 VIOLATION: expected ErrAudioNotRetained for non-contiguous segment indexes [1,3], got %v", err)
	}
	if sttCalls.Load() != 1 {
		t.Fatalf("STT must NOT run when segment indexes have gaps [1,3] (calls=%d)", sttCalls.Load())
	}

	// Confirm the existing transcript revision was NOT overwritten by either rejected attempt!
	wsAfter, err := svc.GetTranscript(ctx, tenantID, actorID, meetingID)
	if err != nil || wsAfter.RevisionVersion != revBeforeFail || !strings.Contains(wsAfter.RenderedMarkdown, "VALID_CONTIGUOUS_0") {
		t.Fatalf("rejected retranscribe unexpectedly mutated transcript: rev=%d want=%d err=%v", wsAfter.RevisionVersion, revBeforeFail, err)
	}
}
