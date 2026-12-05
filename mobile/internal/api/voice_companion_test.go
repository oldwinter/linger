package api_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestVoiceCompanionBriefingAllEndpointsAndRangeStreaming(t *testing.T) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer cl.Close()

	ctx := context.Background()

	// 1. GET /v0/tenants/{tenantId}/voice-companion/briefing-context
	ctxResp, err := cl.GetBriefingContext(ctx, srv.TenantID)
	if err != nil {
		t.Fatalf("GetBriefingContext: %v", err)
	}
	if ctxResp.DateLabel != "Friday, Dec 5" || ctxResp.Counts.AwayRecap != 1 || ctxResp.Counts.CalendarEvents != 1 ||
		ctxResp.Counts.MeetingFollowUps != 1 || ctxResp.Counts.PocketNotes != 1 || ctxResp.Counts.Highlights != 1 {
		t.Fatalf("unexpected briefing context: %+v", ctxResp)
	}

	// Verify snake_case -> camelCase conversion helper preserves all categories with non-nil slices.
	input := ctxResp.ToBriefingInput()
	if input.DateLabel != ctxResp.DateLabel || input.ListenerName != ctxResp.ListenerName {
		t.Fatalf("unexpected briefing input metadata: %+v", input)
	}
	if len(input.AwayRecap) != 1 || input.AwayRecap[0].RoomName != "Product Launch" || input.AwayRecap[0].UnreadCount == nil || *input.AwayRecap[0].UnreadCount != 2 {
		t.Fatalf("unexpected awayRecap conversion: %+v", input.AwayRecap)
	}
	if len(input.CalendarEvents) != 1 || input.CalendarEvents[0].StartTime != "10:00" {
		t.Fatalf("unexpected calendarEvents conversion: %+v", input.CalendarEvents)
	}
	if len(input.MeetingFollowUps) != 1 || input.MeetingFollowUps[0].MeetingTitle != "Architecture Review" {
		t.Fatalf("unexpected meetingFollowUps conversion: %+v", input.MeetingFollowUps)
	}
	if len(input.PocketNotes) != 1 || input.PocketNotes[0].Title != "Commute idea" {
		t.Fatalf("unexpected pocketNotes conversion: %+v", input.PocketNotes)
	}
	if len(input.Highlights) != 1 || input.Highlights[0].Source != "Release Ops" {
		t.Fatalf("unexpected highlights conversion: %+v", input.Highlights)
	}

	// 2. GET /v1/voice-companion/briefings/latest?includeAudio=false when empty -> nil
	latestEmpty, err := cl.GetLatestBriefing(ctx, false)
	if err != nil {
		t.Fatalf("GetLatestBriefing(empty): %v", err)
	}
	if latestEmpty != nil {
		t.Fatalf("expected nil latest briefing initially, got %+v", latestEmpty)
	}

	// 3. POST /v1/voice-companion/briefings/generate
	synth := true
	generated, err := cl.GenerateBriefing(ctx, api.GenerateBriefingRequest{
		Style:             api.BriefingStyleDuo,
		TargetDurationSec: 240,
		SynthesizeAudio:   &synth,
		Input:             input,
	})
	if err != nil {
		t.Fatalf("GenerateBriefing: %v", err)
	}
	if generated.Manifest.ID == "" || generated.Manifest.Style != api.BriefingStyleDuo || len(generated.Manifest.Chapters) != 2 {
		t.Fatalf("unexpected generated manifest: %+v", generated.Manifest)
	}

	// 4. GET /v1/voice-companion/briefings/latest?includeAudio=false strips audioBase64
	latestLite, err := cl.GetLatestBriefing(ctx, false)
	if err != nil {
		t.Fatalf("GetLatestBriefing(false): %v", err)
	}
	if latestLite == nil || latestLite.Manifest.ID != generated.Manifest.ID {
		t.Fatalf("expected latest briefing %q, got %+v", generated.Manifest.ID, latestLite)
	}
	if latestLite.Manifest.Chapters[0].AudioBase64 != "" {
		t.Fatal("expected includeAudio=false to omit chapter audioBase64")
	}

	// Verify includeAudio=true returns embedded audioBase64.
	latestFull, err := cl.GetLatestBriefing(ctx, true)
	if err != nil {
		t.Fatalf("GetLatestBriefing(true): %v", err)
	}
	if latestFull == nil || latestFull.Manifest.Chapters[0].AudioBase64 == "" {
		t.Fatal("expected includeAudio=true to retain embedded chapter audioBase64")
	}

	// 5. GET /v1/voice-companion/briefings/{id}/chapters/{idx}/audio (full 200 + Range 206)
	fullWAV, contentType, err := cl.GetBriefingChapterAudio(ctx, generated.Manifest.ID, 0, "")
	if err != nil {
		t.Fatalf("GetBriefingChapterAudio(full): %v", err)
	}
	if !strings.Contains(contentType, "audio/wav") || len(fullWAV) < 44 || string(fullWAV[:4]) != "RIFF" {
		t.Fatalf("unexpected full WAV download: ct=%q len=%d", contentType, len(fullWAV))
	}

	partWAV, _, err := cl.GetBriefingChapterAudio(ctx, generated.Manifest.ID, 0, "bytes=0-43")
	if err != nil {
		t.Fatalf("GetBriefingChapterAudio(range): %v", err)
	}
	if len(partWAV) != 44 || !bytes.Equal(partWAV, fullWAV[:44]) {
		t.Fatalf("expected exact 44-byte Range header slice, got len=%d", len(partWAV))
	}

	// 6. POST /v1/voice-companion/briefings/{id}/playback
	rate := 1.5
	pbResp, err := cl.ControlBriefingPlayback(ctx, generated.Manifest.ID, api.BriefingPlaybackCommand{
		Action:       "rate",
		PlaybackRate: &rate,
	})
	if err != nil {
		t.Fatalf("ControlBriefingPlayback(rate): %v", err)
	}
	if pbResp.Playback.PlaybackRate != 1.5 {
		t.Fatalf("playbackRate = %v, want 1.5", pbResp.Playback.PlaybackRate)
	}

	resumeTrue := true
	rewind := int64(2000)
	pbRes, err := cl.ControlBriefingPlayback(ctx, generated.Manifest.ID, api.BriefingPlaybackCommand{
		Action:   "complete_handoff",
		Resume:   &resumeTrue,
		RewindMs: &rewind,
	})
	if err != nil {
		t.Fatalf("ControlBriefingPlayback(complete_handoff): %v", err)
	}
	if pbRes.Playback.Kind != api.BriefingPlaybackPlaying {
		t.Fatalf("playback kind after complete_handoff = %q, want playing", pbRes.Playback.Kind)
	}

	// 7. POST /v1/voice-companion/audio/transcribe
	trResp, err := cl.TranscribeCompanionAudio(ctx, api.CompanionAudioTranscribeRequest{
		AudioWAVBase64: base64.StdEncoding.EncodeToString(fullWAV),
		Language:       "en",
	})
	if err != nil {
		t.Fatalf("TranscribeCompanionAudio: %v", err)
	}
	if trResp.Transcript == "" || trResp.DurationMs <= 0 {
		t.Fatalf("unexpected transcribe response: %+v", trResp)
	}

	// 8. POST /v0/tenants/{tenantId}/voice-companion/barge-in
	bargeResp, err := cl.SubmitBriefingBargeIn(ctx, srv.TenantID, api.BriefingBargeInRequest{
		BriefingID:   generated.Manifest.ID,
		ChapterTitle: generated.Manifest.Chapters[0].Title,
		Utterance:    trResp.Transcript,
		IncludeAudio: true,
	})
	if err != nil {
		t.Fatalf("SubmitBriefingBargeIn: %v", err)
	}
	if bargeResp.RoomID != "room_general" || bargeResp.MessageID == "" || bargeResp.AcknowledgementText == "" || bargeResp.AcknowledgementAudioB64 == "" {
		t.Fatalf("unexpected barge-in response: %+v", bargeResp)
	}
}

func TestVoiceCompanionErrorHandlingAndSizeCap(t *testing.T) {
	oversizeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/voice-companion/briefings/big/chapters/0/audio":
			w.Header().Set("Content-Type", "audio/wav")
			w.WriteHeader(http.StatusOK)
			chunk := make([]byte, 1<<20)
			for range 25 {
				_, _ = w.Write(chunk)
			}
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"SERVICE_UNAVAILABLE","message":"host asleep"}}`))
		}
	}))
	defer oversizeSrv.Close()

	cl, err := api.NewClient(api.ClientConfig{
		BaseURL:        oversizeSrv.URL,
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer cl.Close()

	ctx := context.Background()
	if _, _, err := cl.GetBriefingChapterAudio(ctx, "big", 0, ""); err == nil || !strings.Contains(err.Error(), "exceeds maximum allowed size") {
		t.Fatalf("expected 24 MiB chapter audio cap error, got %v", err)
	}
	if _, _, err := cl.GetBriefingChapterAudio(ctx, "big", -1, ""); err == nil {
		t.Fatal("expected error for negative chapterIndex")
	}
	if _, err := cl.GetBriefingContext(ctx, ""); err == nil {
		t.Fatal("expected error for empty tenantID")
	}
	if _, err := cl.GetBriefingContext(ctx, "ten_1"); err == nil || !api.IsHostUnreachableError(err) {
		t.Fatalf("expected 503 error to classify as host unreachable, got %v", err)
	}
	if !api.IsHostUnreachableError(context.DeadlineExceeded) {
		t.Fatal("expected DeadlineExceeded to classify as host unreachable")
	}
	if api.IsHostUnreachableError(errors.New("plain parse error")) {
		t.Fatal("plain non-network error must not classify as host unreachable")
	}
}
