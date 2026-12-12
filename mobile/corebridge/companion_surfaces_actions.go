package corebridge

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"math"
	"mime"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

const (
	// maxQuickTalkAudioBytes caps staged QuickTalk WAV clips read from cache_dir/data_dir.
	// 60 seconds of 16 kHz mono 16-bit PCM WAV is ~1.92 MiB; 12 MiB leaves ample headroom.
	maxQuickTalkAudioBytes       int64 = 12 * 1024 * 1024
	maxCompanionInlineAudioBytes       = 24 << 20
	defaultBriefingDurationSec         = 240
)

// --- Bridge DTOs (explicit snake_case for resilient Kotlin decoding) ---

// BriefingChapterDTO is the snake_case bridge projection of one briefing chapter.
type BriefingChapterDTO struct {
	ChapterID    string `json:"chapter_id"`
	Index        int    `json:"index"`
	Title        string `json:"title"`
	Speaker      string `json:"speaker"`
	SpeakerRole  string `json:"speaker_role"`
	Text         string `json:"text"`
	StartMs      int64  `json:"start_ms"`
	EndMs        int64  `json:"end_ms"`
	DurationMs   int64  `json:"duration_ms"`
	ContentType  string `json:"content_type,omitempty"`
	SampleRateHz int    `json:"sample_rate_hz,omitempty"`
}

// BriefingManifestDTO is the snake_case bridge projection of BriefingPodcastManifest.
type BriefingManifestDTO struct {
	ID                string               `json:"id"`
	Title             string               `json:"title"`
	Style             string               `json:"style"`
	GeneratedBy       string               `json:"generated_by,omitempty"`
	CreatedAt         string               `json:"created_at,omitempty"`
	TotalDurationMs   int64                `json:"total_duration_ms"`
	TargetDurationSec int                  `json:"target_duration_sec,omitempty"`
	AudioFormat       string               `json:"audio_format"`
	Chapters          []BriefingChapterDTO `json:"chapters"`
}

// BriefingBargeInHandoffDTO is the snake_case bridge projection of BriefingBargeInHandoff.
type BriefingBargeInHandoffDTO struct {
	HandoffID        string `json:"handoff_id"`
	BriefingID       string `json:"briefing_id"`
	InterruptedAtMs  int64  `json:"interrupted_at_ms"`
	ResumePositionMs int64  `json:"resume_position_ms"`
	ChapterID        string `json:"chapter_id"`
	ChapterIndex     int    `json:"chapter_index"`
	ChapterTitle     string `json:"chapter_title"`
	ChapterSpeaker   string `json:"chapter_speaker"`
	ChapterExcerpt   string `json:"chapter_excerpt,omitempty"`
	UserUtterance    string `json:"user_utterance"`
	CreatedAtMs      int64  `json:"created_at_ms,omitempty"`
}

// BriefingPlaybackDTO is the snake_case bridge projection of BriefingPlaybackState.
type BriefingPlaybackDTO struct {
	Kind         string                     `json:"kind"`
	PositionMs   int64                      `json:"position_ms"`
	ChapterIndex int                        `json:"chapter_index"`
	PlaybackRate float64                    `json:"playback_rate"`
	Reason       string                     `json:"reason,omitempty"`
	StartedAtMs  int64                      `json:"started_at_ms,omitempty"`
	Handoff      *BriefingBargeInHandoffDTO `json:"handoff,omitempty"`
}

// BriefingSessionDTO combines a briefing manifest with its current playback state.
type BriefingSessionDTO struct {
	Manifest BriefingManifestDTO `json:"manifest"`
	Playback BriefingPlaybackDTO `json:"playback"`
}

// BriefingLatestResultDTO is returned by briefing.latest.
type BriefingLatestResultDTO struct {
	Context     *api.BriefingContextResponse `json:"context,omitempty"`
	Session     *BriefingSessionDTO          `json:"session,omitempty"`
	HostOffline bool                         `json:"host_offline,omitempty"`
	Demo        bool                         `json:"demo,omitempty"`
}

// BriefingGenerateResultDTO is returned by briefing.generate.
type BriefingGenerateResultDTO struct {
	Context *api.BriefingContextResponse `json:"context,omitempty"`
	Session BriefingSessionDTO           `json:"session"`
	Demo    bool                         `json:"demo,omitempty"`
}

// BriefingChapterAudioDTO is returned by briefing.chapterAudio with the local cached path.
type BriefingChapterAudioDTO struct {
	BriefingID   string `json:"briefing_id"`
	ChapterIndex int    `json:"chapter_index"`
	Path         string `json:"path"`
	Mime         string `json:"mime"`
	Bytes        int64  `json:"bytes"`
	Cached       bool   `json:"cached"`
	Demo         bool   `json:"demo,omitempty"`
}

// BriefingControlResultDTO is returned by briefing.control.
type BriefingControlResultDTO struct {
	Playback BriefingPlaybackDTO        `json:"playback"`
	Handoff  *BriefingBargeInHandoffDTO `json:"handoff,omitempty"`
	Demo     bool                       `json:"demo,omitempty"`
}

// BriefingBargeInResultDTO is returned by briefing.bargeIn.
type BriefingBargeInResultDTO struct {
	RoomID              string `json:"room_id"`
	MessageID           string `json:"message_id"`
	RunID               string `json:"run_id,omitempty"`
	AcknowledgementText string `json:"acknowledgement_text"`
	Utterance           string `json:"utterance"`
	ChapterTitle        string `json:"chapter_title,omitempty"`
	AudioPath           string `json:"audio_path,omitempty"`
	ContentType         string `json:"content_type,omitempty"`
	Demo                bool   `json:"demo,omitempty"`
}

// QuickTalkTranscribeResultDTO is returned by quicktalk.transcribe.
type QuickTalkTranscribeResultDTO struct {
	Transcript string `json:"transcript"`
	DurationMs int64  `json:"duration_ms,omitempty"`
	Language   string `json:"language,omitempty"`
	Demo       bool   `json:"demo,omitempty"`
}

// QuickTalkSubmitResultDTO is returned by quicktalk.submit.
type QuickTalkSubmitResultDTO struct {
	Status                string `json:"status"`
	RoomID                string `json:"room_id,omitempty"`
	MessageID             string `json:"message_id,omitempty"`
	RunID                 string `json:"run_id,omitempty"`
	ReplyText             string `json:"reply_text,omitempty"`
	FriendlyStatusMessage string `json:"friendly_status_message,omitempty"`
	AudioPath             string `json:"audio_path,omitempty"`
	ContentType           string `json:"content_type,omitempty"`
	OfflineQueued         bool   `json:"offline_queued,omitempty"`
	PendingCount          int    `json:"pending_count"`
	Demo                  bool   `json:"demo,omitempty"`
}

// QuickTalkPendingItemDTO describes one queued offline QuickTalk prompt.
type QuickTalkPendingItemDTO struct {
	IdempotencyKey string `json:"idempotency_key"`
	Utterance      string `json:"utterance"`
	Source         string `json:"source"`
	QueuedAt       string `json:"queued_at,omitempty"`
}

// QuickTalkPendingResultDTO is returned by quicktalk.pending.
type QuickTalkPendingResultDTO struct {
	Items    []QuickTalkPendingItemDTO `json:"items"`
	Count    int                       `json:"count"`
	CanFlush bool                      `json:"can_flush"`
	Demo     bool                      `json:"demo,omitempty"`
}

// QuickTalkFlushResultDTO is returned by quicktalk.flush.
type QuickTalkFlushResultDTO struct {
	Flushed   int                       `json:"flushed"`
	Remaining int                       `json:"remaining"`
	Items     []QuickTalkPendingItemDTO `json:"items"`
	Demo      bool                      `json:"demo,omitempty"`
}

// PinnedWidgetItemDTO is the bridge projection of one pinned live widget card.
type PinnedWidgetItemDTO struct {
	ID              string                  `json:"id"`
	TenantID        string                  `json:"tenant_id,omitempty"`
	OwnerActorID    string                  `json:"owner_actor_id,omitempty"`
	SourceRoomID    string                  `json:"source_room_id"`
	SourceMessageID string                  `json:"source_message_id,omitempty"`
	Title           string                  `json:"title"`
	PlainFallback   string                  `json:"plain_fallback,omitempty"`
	SummaryJSON     api.PinnedWidgetSummary `json:"summary_json"`
	SizePreset      string                  `json:"size_preset"`
	DesktopPinned   bool                    `json:"desktop_pinned"`
	CreatedAt       string                  `json:"created_at,omitempty"`
	UpdatedAt       string                  `json:"updated_at,omitempty"`
}

// PinnedWidgetListResultDTO is returned by pinned.list.
type PinnedWidgetListResultDTO struct {
	Items              []PinnedWidgetItemDTO `json:"items"`
	MaxWidgets         int                   `json:"max_widgets"`
	MaxDesktopPinned   int                   `json:"max_desktop_pinned"`
	DesktopPinnedCount int                   `json:"desktop_pinned_count"`
	Demo               bool                  `json:"demo,omitempty"`
}

// PinnedWidgetMutationResultDTO is returned by pinned.create and pinned.update.
type PinnedWidgetMutationResultDTO struct {
	Widget PinnedWidgetItemDTO       `json:"widget"`
	List   PinnedWidgetListResultDTO `json:"list"`
	Demo   bool                      `json:"demo,omitempty"`
}

// PinnedWidgetDeleteResultDTO is returned by pinned.delete.
type PinnedWidgetDeleteResultDTO struct {
	DeletedID string                    `json:"deleted_id"`
	List      PinnedWidgetListResultDTO `json:"list"`
	Demo      bool                      `json:"demo,omitempty"`
}

func (r *Runtime) dispatchCompanionSurfacesAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "briefing.latest":
		data, code, err := r.handleBriefingLatest(ctx)
		return data, code, true, err

	case "briefing.generate":
		data, code, err := r.handleBriefingGenerate(ctx, payload)
		return data, code, true, err

	case "briefing.chapterAudio":
		data, code, err := r.handleBriefingChapterAudio(ctx, payload)
		return data, code, true, err

	case "briefing.control":
		data, code, err := r.handleBriefingControl(ctx, payload)
		return data, code, true, err

	case "briefing.bargeIn":
		data, code, err := r.handleBriefingBargeIn(ctx, payload)
		return data, code, true, err

	case "quicktalk.transcribe":
		data, code, err := r.handleQuickTalkTranscribe(ctx, payload)
		return data, code, true, err

	case "quicktalk.submit":
		data, code, err := r.handleQuickTalkSubmit(ctx, payload)
		return data, code, true, err

	case "quicktalk.pending":
		data, code, err := r.handleQuickTalkPending(ctx)
		return data, code, true, err

	case "quicktalk.flush":
		data, code, err := r.handleQuickTalkFlush(ctx)
		return data, code, true, err

	case "pinned.list":
		data, code, err := r.handlePinnedList(ctx, payload)
		return data, code, true, err

	case "pinned.briefing":
		var p struct {
			WidgetID string `json:"widget_id"`
			api.RenderBriefingRequest
		}
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", true, err
		}
		if r.demoRef() != nil {
			return nil, "NOT_CONNECTED", true, errors.New("briefing requires a connected host")
		}
		out, err := r.store.RenderPinnedBriefing(ctx, p.WidgetID, p.RenderBriefingRequest)
		if err != nil {
			return nil, classifyCompanionErrorCode(err), true, errors.New(api.PresentError(err))
		}
		return out, "", true, nil
	case "pinned.create":
		data, code, err := r.handlePinnedCreate(ctx, payload)
		return data, code, true, err

	case "pinned.update":
		data, code, err := r.handlePinnedUpdate(ctx, payload)
		return data, code, true, err

	case "pinned.delete":
		data, code, err := r.handlePinnedDelete(ctx, payload)
		return data, code, true, err

	default:
		return nil, "", false, nil
	}
}

// --- Briefing Handlers ---

func (r *Runtime) handleBriefingLatest(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return companionDemoFor(d).latestBriefing(), "", nil
	}
	client := r.store.Client()
	snap := r.store.Snapshot()
	tenantID := strings.TrimSpace(snap.TenantID)
	if client == nil || tenantID == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	var (
		wg      sync.WaitGroup
		ctxResp api.BriefingContextResponse
		ctxErr  error
		latest  *api.BriefingSessionView
		latErr  error
	)
	wg.Add(2)
	go func() {
		defer wg.Done()
		ctxResp, ctxErr = client.GetBriefingContext(ctx, tenantID)
	}()
	go func() {
		defer wg.Done()
		latest, latErr = client.GetLatestBriefing(ctx, false)
	}()
	wg.Wait()

	// 404 on /latest simply means no briefing has been generated yet.
	if latErr != nil && isCompanionNotFoundError(latErr) {
		latErr = nil
		latest = nil
	}

	if ctxErr != nil && latErr != nil {
		if api.IsHostUnreachableError(ctxErr) || api.IsHostUnreachableError(latErr) {
			return nil, "HOST_OFFLINE", errors.New(api.PresentError(ctxErr))
		}
		return nil, classifyCompanionErrorCode(ctxErr), errors.New(api.PresentError(ctxErr))
	}

	out := BriefingLatestResultDTO{}
	if ctxErr == nil {
		norm := normalizeBriefingContext(ctxResp)
		out.Context = &norm
	} else if api.IsHostUnreachableError(ctxErr) {
		out.HostOffline = true
	}
	if latErr == nil && latest != nil {
		sess := toBriefingSessionDTO(*latest)
		out.Session = &sess
	} else if latErr != nil && api.IsHostUnreachableError(latErr) {
		out.HostOffline = true
	}
	return out, "", nil
}

func (r *Runtime) handleBriefingGenerate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Style             string `json:"style,omitempty"`
		TargetDurationSec int    `json:"target_duration_sec,omitempty"`
		SynthesizeAudio   *bool  `json:"synthesize_audio,omitempty"`
	}
	if len(strings.TrimSpace(string(payload))) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	style := strings.ToLower(strings.TrimSpace(p.Style))
	if style != api.BriefingStyleSolo {
		style = api.BriefingStyleDuo
	}
	targetDur := p.TargetDurationSec
	if targetDur <= 0 {
		targetDur = defaultBriefingDurationSec
	}
	synth := true
	if p.SynthesizeAudio != nil {
		synth = *p.SynthesizeAudio
	}

	if d := r.demoRef(); d != nil {
		return companionDemoFor(d).generateBriefing(style, targetDur, synth), "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	tenantID := strings.TrimSpace(snap.TenantID)
	if client == nil || tenantID == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	var (
		ctxPtr *api.BriefingContextResponse
		input  api.BriefingInput
	)
	if ctxResp, err := client.GetBriefingContext(ctx, tenantID); err == nil {
		norm := normalizeBriefingContext(ctxResp)
		ctxPtr = &norm
		input = norm.ToBriefingInput()
	} else if api.IsHostUnreachableError(err) {
		return nil, "HOST_OFFLINE", errors.New(api.PresentError(err))
	}

	sess, err := client.GenerateBriefing(ctx, api.GenerateBriefingRequest{
		Style:             style,
		TargetDurationSec: targetDur,
		SynthesizeAudio:   &synth,
		Input:             input,
	})
	if err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	return BriefingGenerateResultDTO{
		Context: ctxPtr,
		Session: toBriefingSessionDTO(sess),
	}, "", nil
}

func (r *Runtime) handleBriefingChapterAudio(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		BriefingID   string `json:"briefing_id"`
		ChapterIndex int    `json:"chapter_index"`
		ForceRefresh bool   `json:"force_refresh,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	briefingID := strings.TrimSpace(p.BriefingID)
	if briefingID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: briefing.chapterAudio requires briefing_id")
	}
	if p.ChapterIndex < 0 {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: chapter_index must be non-negative")
	}

	m := r.media
	if m == nil {
		return nil, "ACTION_FAILED", errors.New("corebridge: media cache unavailable")
	}

	if d := r.demoRef(); d != nil {
		res, code, err := r.writeDemoBriefingChapterAudio(briefingID, p.ChapterIndex, p.ForceRefresh)
		if err != nil {
			return nil, code, err
		}
		return BriefingChapterAudioDTO{
			BriefingID:   briefingID,
			ChapterIndex: p.ChapterIndex,
			Path:         res.Path,
			Mime:         res.Mime,
			Bytes:        res.Bytes,
			Cached:       res.Cached,
			Demo:         true,
		}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	snap := r.store.Snapshot()
	scopeKey := strings.TrimRight(strings.TrimSpace(snap.ActiveEndpoint), "/")
	if scopeKey == "" {
		scopeKey = strings.TrimRight(strings.TrimSpace(client.BaseURL()), "/")
	}
	sum := sha256.Sum256([]byte("briefing-chapter-audio\x00" + scopeKey + "\x00" + briefingID + "\x00" + strconv.Itoa(p.ChapterIndex)))
	key := hex.EncodeToString(sum[:])

	unlock := m.acquireKeyLock(key)
	defer unlock()

	metaDir := filepath.Join(m.dir, "meta")
	metaPath := filepath.Join(metaDir, key+".meta")

	m.clearMu.RLock()
	startGen := m.gen
	var prevPath string
	if existing, ok := m.findCachedLocked(key, metaPath); ok {
		if !p.ForceRefresh {
			m.clearMu.RUnlock()
			return BriefingChapterAudioDTO{
				BriefingID:   briefingID,
				ChapterIndex: p.ChapterIndex,
				Path:         existing.Path,
				Mime:         existing.Mime,
				Bytes:        existing.Bytes,
				Cached:       true,
			}, "", nil
		}
		prevPath = existing.Path
	}
	m.clearMu.RUnlock()

	raw, contentType, err := client.GetBriefingChapterAudio(ctx, briefingID, p.ChapterIndex, "")
	if err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}
	if len(raw) == 0 {
		return nil, "ACTION_FAILED", errors.New("corebridge: empty chapter audio response")
	}
	if int64(len(raw)) > api.MaxBriefingChapterAudioBytes {
		return nil, "PAYLOAD_TOO_LARGE", fmt.Errorf("corebridge: chapter audio exceeds %d bytes", api.MaxBriefingChapterAudioBytes)
	}

	contentType = normalizeAudioContentType(contentType, api.BriefingAudioFormatWAV)
	ext := audioMediaExtension(contentType, "/chapter.wav")
	res, code, err := writeCachedBytes(m, key, ext, contentType, raw, startGen, prevPath, metaDir, metaPath)
	if err != nil {
		return nil, code, err
	}
	return BriefingChapterAudioDTO{
		BriefingID:   briefingID,
		ChapterIndex: p.ChapterIndex,
		Path:         res.Path,
		Mime:         res.Mime,
		Bytes:        res.Bytes,
		Cached:       false,
	}, "", nil
}

func (r *Runtime) writeDemoBriefingChapterAudio(briefingID string, chapterIndex int, forceRefresh bool) (MediaFetchResult, string, error) {
	m := r.media
	if m == nil {
		return MediaFetchResult{}, "ACTION_FAILED", errors.New("corebridge: media cache unavailable")
	}
	sum := sha256.Sum256([]byte("demo-briefing-chapter-audio\x00" + briefingID + "\x00" + strconv.Itoa(chapterIndex)))
	key := hex.EncodeToString(sum[:])

	unlock := m.acquireKeyLock(key)
	defer unlock()

	metaDir := filepath.Join(m.dir, "meta")
	metaPath := filepath.Join(metaDir, key+".meta")

	m.clearMu.RLock()
	startGen := m.gen
	var prevPath string
	if existing, ok := m.findCachedLocked(key, metaPath); ok {
		if !forceRefresh {
			m.clearMu.RUnlock()
			return existing, "", nil
		}
		prevPath = existing.Path
	}
	m.clearMu.RUnlock()

	wav := synthesizeBriefingChapterDemoWAV(chapterIndex)
	return writeCachedBytes(m, key, ".wav", api.BriefingAudioFormatWAV, wav, startGen, prevPath, metaDir, metaPath)
}

func (r *Runtime) handleBriefingControl(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		BriefingID   string   `json:"briefing_id"`
		Action       string   `json:"action"`
		PositionMs   *int64   `json:"position_ms,omitempty"`
		ChapterIndex *int     `json:"chapter_index,omitempty"`
		PlaybackRate *float64 `json:"playback_rate,omitempty"`
		Utterance    string   `json:"utterance,omitempty"`
		Resume       *bool    `json:"resume,omitempty"`
		RewindMs     *int64   `json:"rewind_ms,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	briefingID := strings.TrimSpace(p.BriefingID)
	action := strings.ToLower(strings.TrimSpace(p.Action))
	if briefingID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: briefing.control requires briefing_id")
	}
	switch action {
	case "play", "pause", "resume", "chapter", "rate", "seek", "barge_in", "complete_handoff":
	default:
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported briefing control action %q", p.Action)
	}

	cmd := api.BriefingPlaybackCommand{
		Action:       action,
		PositionMs:   p.PositionMs,
		ChapterIndex: p.ChapterIndex,
		PlaybackRate: p.PlaybackRate,
		Utterance:    strings.TrimSpace(p.Utterance),
		Resume:       p.Resume,
		RewindMs:     p.RewindMs,
	}

	if d := r.demoRef(); d != nil {
		return companionDemoFor(d).controlPlayback(briefingID, cmd), "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}
	resp, err := client.ControlBriefingPlayback(ctx, briefingID, cmd)
	if err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}
	return BriefingControlResultDTO{
		Playback: toBriefingPlaybackDTO(resp.Playback),
		Handoff:  toBriefingHandoffDTO(resp.Handoff),
	}, "", nil
}

func (r *Runtime) handleBriefingBargeIn(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		BriefingID    string `json:"briefing_id"`
		ChapterTitle  string `json:"chapter_title,omitempty"`
		Utterance     string `json:"utterance"`
		TargetActorID string `json:"target_actor_id,omitempty"`
		IncludeAudio  bool   `json:"include_audio,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	utterance := strings.TrimSpace(p.Utterance)
	if utterance == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: briefing.bargeIn requires utterance")
	}
	briefingID := strings.TrimSpace(p.BriefingID)
	chapterTitle := strings.TrimSpace(p.ChapterTitle)

	if d := r.demoRef(); d != nil {
		res := companionDemoFor(d).bargeIn(briefingID, chapterTitle, utterance)
		if p.IncludeAudio && r.media != nil {
			if cached, err := r.cacheInlineAudioBytes("demo-bargein-"+res.MessageID, api.BriefingAudioFormatWAV, synthesizeDemoToneWAV(16000, 750)); err == nil {
				res.AudioPath = cached.Path
				res.ContentType = cached.Mime
			}
		}
		return res, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	tenantID := strings.TrimSpace(snap.TenantID)
	if client == nil || tenantID == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	resp, err := client.SubmitBriefingBargeIn(ctx, tenantID, api.BriefingBargeInRequest{
		BriefingID:    briefingID,
		ChapterTitle:  chapterTitle,
		Utterance:     utterance,
		TargetActorID: strings.TrimSpace(p.TargetActorID),
		IncludeAudio:  p.IncludeAudio,
	})
	if err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	out := BriefingBargeInResultDTO{
		RoomID:              strings.TrimSpace(resp.RoomID),
		MessageID:           strings.TrimSpace(resp.MessageID),
		RunID:               strings.TrimSpace(resp.RunID),
		AcknowledgementText: strings.TrimSpace(resp.AcknowledgementText),
		Utterance:           utterance,
		ChapterTitle:        chapterTitle,
		ContentType:         strings.TrimSpace(resp.ContentType),
	}
	if audioPath, audioMime := r.cacheBase64AudioIfPresent("briefing-bargein-"+out.MessageID, resp.AcknowledgementAudioB64, resp.ContentType); audioPath != "" {
		out.AudioPath = audioPath
		out.ContentType = audioMime
	}
	return out, "", nil
}

// --- QuickTalk Handlers ---

func (r *Runtime) handleQuickTalkTranscribe(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Path     string `json:"path"`
		Language string `json:"language,omitempty"`
		MimeType string `json:"mime_type,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	// Confine staged audio files to app cache_dir / data_dir with symlink, regular-file, and size checks.
	resolvedPath, code, err := resolveConfinedFilePath(p.Path, r.allowedUploadRoots())
	if err != nil {
		return nil, code, err
	}
	data, code, err := readBoundedUploadFile(resolvedPath, maxQuickTalkAudioBytes)
	if err != nil {
		return nil, code, err
	}

	mimeType := normalizeAudioContentType(p.MimeType, api.BriefingAudioFormatWAV)
	if mimeType == api.BriefingAudioFormatWAV || mimeType == "audio/x-wav" || mimeType == "audio/wave" {
		if !isValidRIFFWAV(data) {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: staged quicktalk audio is not a valid RIFF/WAVE file")
		}
	}

	lang := strings.TrimSpace(p.Language)
	if d := r.demoRef(); d != nil {
		return companionDemoFor(d).transcribeQuickTalk(data, lang), "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || !snap.Online {
		return nil, "HOST_OFFLINE", errors.New("corebridge: desktop host is offline for audio transcription")
	}

	resp, err := client.TranscribeCompanionAudio(ctx, api.CompanionAudioTranscribeRequest{
		AudioWAVBase64: base64.StdEncoding.EncodeToString(data),
		Language:       lang,
		MimeType:       mimeType,
	})
	if err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	return QuickTalkTranscribeResultDTO{
		Transcript: strings.TrimSpace(resp.Transcript),
		DurationMs: resp.DurationMs,
		Language:   strings.TrimSpace(resp.Language),
	}, "", nil
}

func (r *Runtime) handleQuickTalkSubmit(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Utterance    string `json:"utterance"`
		Source       string `json:"source,omitempty"`
		IncludeAudio bool   `json:"include_audio,omitempty"`
		TimeoutMs    int    `json:"timeout_ms,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	utterance := strings.TrimSpace(p.Utterance)
	if utterance == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: quicktalk.submit requires utterance")
	}
	source := api.NormalizeQuickAskSource(p.Source)
	timeoutMs := p.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = api.DefaultQuickAskTimeoutMs
	}

	if d := r.demoRef(); d != nil {
		res := companionDemoFor(d).submitQuickAsk(utterance, source)
		if p.IncludeAudio && r.media != nil {
			if cached, err := r.cacheInlineAudioBytes("demo-quicktalk-"+res.MessageID, api.BriefingAudioFormatWAV, synthesizeDemoToneWAV(16000, 900)); err == nil {
				res.AudioPath = cached.Path
				res.ContentType = cached.Mime
			}
		}
		return res, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	tenantID := strings.TrimSpace(snap.TenantID)

	queueOffline := func() (any, string, error) {
		count, qErr := r.store.QueueQuickAsk(ctx, utterance, source)
		if qErr != nil {
			return nil, "ACTION_FAILED", qErr
		}
		r.coalescer.MarkDirty("core")
		return QuickTalkSubmitResultDTO{
			Status:        api.QuickAskStatusQueued,
			OfflineQueued: true,
			PendingCount:  count,
		}, "", nil
	}

	if client == nil || tenantID == "" || !snap.Online {
		return queueOffline()
	}

	resp, err := client.SubmitQuickAsk(ctx, tenantID, api.TenantQuickAskRequest{
		Utterance:    utterance,
		Source:       source,
		IncludeAudio: p.IncludeAudio,
		TimeoutMs:    timeoutMs,
	})
	if err != nil {
		if api.IsHostUnreachableError(err) {
			return queueOffline()
		}
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	out := QuickTalkSubmitResultDTO{
		Status:                firstNonEmpty(resp.Status, api.QuickAskStatusAnswered),
		RoomID:                strings.TrimSpace(resp.RoomID),
		MessageID:             strings.TrimSpace(resp.MessageID),
		RunID:                 strings.TrimSpace(resp.RunID),
		ReplyText:             strings.TrimSpace(resp.ReplyText),
		FriendlyStatusMessage: strings.TrimSpace(resp.FriendlyStatusMessage),
		ContentType:           strings.TrimSpace(resp.ContentType),
		PendingCount:          r.store.Snapshot().PendingQuickAsks,
	}
	if audioPath, audioMime := r.cacheBase64AudioIfPresent("quicktalk-reply-"+out.MessageID, resp.ReplyAudioBase64, resp.ContentType); audioPath != "" {
		out.AudioPath = audioPath
		out.ContentType = audioMime
	}
	return out, "", nil
}

func (r *Runtime) handleQuickTalkPending(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return companionDemoFor(d).pendingQuickAsks(), "", nil
	}
	items := r.store.PendingQuickAskItems(ctx)
	snap := r.store.Snapshot()
	canFlush := snap.Online && r.store.Client() != nil
	dtos := make([]QuickTalkPendingItemDTO, 0, len(items))
	for _, it := range items {
		queuedAt := ""
		if !it.QueuedAt.IsZero() {
			queuedAt = it.QueuedAt.UTC().Format(time.RFC3339)
		}
		dtos = append(dtos, QuickTalkPendingItemDTO{
			IdempotencyKey: it.IdempotencyKey,
			Utterance:      it.Utterance,
			Source:         api.NormalizeQuickAskSource(it.Source),
			QueuedAt:       queuedAt,
		})
	}
	return QuickTalkPendingResultDTO{
		Items:    dtos,
		Count:    len(dtos),
		CanFlush: canFlush,
	}, "", nil
}

func (r *Runtime) handleQuickTalkFlush(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return companionDemoFor(d).flushQuickAsks(), "", nil
	}
	sent, err := r.store.DrainQuickAskOutbox(ctx)
	r.coalescer.MarkDirty("core")
	remaining := r.store.PendingQuickAskItems(ctx)
	dtos := make([]QuickTalkPendingItemDTO, 0, len(remaining))
	for _, it := range remaining {
		queuedAt := ""
		if !it.QueuedAt.IsZero() {
			queuedAt = it.QueuedAt.UTC().Format(time.RFC3339)
		}
		dtos = append(dtos, QuickTalkPendingItemDTO{
			IdempotencyKey: it.IdempotencyKey,
			Utterance:      it.Utterance,
			Source:         api.NormalizeQuickAskSource(it.Source),
			QueuedAt:       queuedAt,
		})
	}
	if err != nil && sent == 0 {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}
	return QuickTalkFlushResultDTO{
		Flushed:   sent,
		Remaining: len(dtos),
		Items:     dtos,
	}, "", nil
}

// --- Pinned Widget Cards Handlers ---

func (r *Runtime) handlePinnedList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Refresh *bool `json:"refresh,omitempty"`
	}
	if len(strings.TrimSpace(string(payload))) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	wantRefresh := true
	if p.Refresh != nil {
		wantRefresh = *p.Refresh
	}

	if d := r.demoRef(); d != nil {
		return companionDemoFor(d).listPinnedWidgets(), "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	if wantRefresh || len(snap.PinnedWidgets) == 0 {
		if err := r.store.RefreshPinnedWidgets(ctx); err != nil {
			return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
		}
		snap = r.store.Snapshot()
	}

	return buildPinnedWidgetListDTO(snap.PinnedWidgets, snap.PinnedWidgetsMax, snap.PinnedWidgetsMaxDesktop, false), "", nil
}

func (r *Runtime) handlePinnedCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Briefing        *api.CommuteBriefing            `json:"briefing,omitempty"`
		SourceRoomID    string                          `json:"source_room_id,omitempty"`
		SourceMessageID string                          `json:"source_message_id,omitempty"`
		Title           string                          `json:"title"`
		Headline        string                          `json:"headline,omitempty"`
		HTMLFragment    string                          `json:"html_fragment,omitempty"`
		SizePreset      string                          `json:"size_preset,omitempty"`
		DesktopPinned   bool                            `json:"desktop_pinned,omitempty"`
		Metrics         []api.PinnedWidgetSummaryMetric `json:"metrics,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	cleanTitle := api.TruncateRunes(api.ScrubPinnedWidgetText(p.Title), api.MaxPinnedWidgetTitleRunes)
	if cleanTitle == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: pinned.create requires title")
	}
	preset := api.NormalizePinnedWidgetSizePreset(api.PinnedWidgetSizePreset(p.SizePreset))
	summary := api.SanitizePinnedWidgetSummary(api.PinnedWidgetSummary{
		Headline:     p.Headline,
		Metrics:      p.Metrics,
		UpdatedLabel: "Just now",
	})
	if p.Briefing != nil {
		if r.demoRef() != nil || p.SourceMessageID == "" || p.SourceRoomID == "" {
			return nil, "INVALID_PAYLOAD", errors.New("briefing requires a connected message")
		}
		summary = api.PinnedWidgetSummary{Briefing: p.Briefing}
	}
	htmlFrag := strings.TrimSpace(p.HTMLFragment)
	if htmlFrag == "" {
		htmlFrag = buildMinimalPinnedCardHTML(cleanTitle, summary)
	}
	if len(htmlFrag) > api.MaxPinnedWidgetHTMLBytes {
		return nil, "PAYLOAD_TOO_LARGE", api.ErrPinnedWidgetHTMLTooLarge
	}

	if d := r.demoRef(); d != nil {
		roomID := strings.TrimSpace(p.SourceRoomID)
		if roomID == "" {
			roomID = "room_scout"
		}
		msgID := strings.TrimSpace(p.SourceMessageID)
		if msgID == "" {
			msgID = fmt.Sprintf("manual_card_%d", time.Now().UnixNano())
		}
		res, code, err := companionDemoFor(d).createPinnedWidget(
			roomID,
			msgID,
			cleanTitle,
			htmlFrag,
			summary,
			preset,
			p.DesktopPinned,
		)
		if err != nil {
			return nil, code, err
		}
		return res, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	roomID := strings.TrimSpace(p.SourceRoomID)
	if roomID == "" && len(snap.Rooms) > 0 {
		roomID = snap.Rooms[0].ID
	}
	if roomID == "" {
		roomID = "room_general"
	}
	msgID := strings.TrimSpace(p.SourceMessageID)
	if msgID == "" {
		msgID = fmt.Sprintf("manual_card_%d", time.Now().UnixNano())
	}
	desktopPinned := p.DesktopPinned
	created, err := r.store.CreatePinnedWidget(ctx, api.CreatePinnedWidgetRequest{
		SourceRoomID:    roomID,
		SourceMessageID: msgID,
		Title:           cleanTitle,
		HTMLFragment:    htmlFrag,
		SummaryJSON:     &summary,
		SizePreset:      &preset,
		DesktopPinned:   &desktopPinned,
	})
	if err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	fresh := r.store.Snapshot()
	return PinnedWidgetMutationResultDTO{
		Widget: toPinnedWidgetItemDTO(created),
		List:   buildPinnedWidgetListDTO(fresh.PinnedWidgets, fresh.PinnedWidgetsMax, fresh.PinnedWidgetsMaxDesktop, false),
	}, "", nil
}

func (r *Runtime) handlePinnedUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Briefing          *api.CommuteBriefing             `json:"briefing,omitempty"`
		ExpectedUpdatedAt string                           `json:"expected_updated_at,omitempty"`
		WidgetID          string                           `json:"widget_id"`
		Title             *string                          `json:"title,omitempty"`
		Headline          *string                          `json:"headline,omitempty"`
		SizePreset        *string                          `json:"size_preset,omitempty"`
		DesktopPinned     *bool                            `json:"desktop_pinned,omitempty"`
		Metrics           *[]api.PinnedWidgetSummaryMetric `json:"metrics,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	widgetID := strings.TrimSpace(p.WidgetID)
	if widgetID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: pinned.update requires widget_id")
	}

	var cleanTitle *string
	if p.Title != nil {
		t := api.TruncateRunes(api.ScrubPinnedWidgetText(*p.Title), api.MaxPinnedWidgetTitleRunes)
		if t == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: title cannot be empty")
		}
		cleanTitle = &t
	}
	var normPreset *api.PinnedWidgetSizePreset
	if p.SizePreset != nil {
		norm := api.NormalizePinnedWidgetSizePreset(api.PinnedWidgetSizePreset(*p.SizePreset))
		normPreset = &norm
	}

	if d := r.demoRef(); d != nil {
		res, code, err := companionDemoFor(d).updatePinnedWidget(widgetID, cleanTitle, p.Headline, normPreset, p.DesktopPinned, p.Metrics)
		if err != nil {
			return nil, code, err
		}
		return res, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	var summaryPtr *api.PinnedWidgetSummary
	if p.Headline != nil || p.Metrics != nil {
		var base api.PinnedWidgetSummary
		for _, w := range snap.PinnedWidgets {
			if w.ID == widgetID {
				base = w.SummaryJSON
				break
			}
		}
		if p.Headline != nil {
			base.Headline = *p.Headline
		}
		if p.Metrics != nil {
			base.Metrics = *p.Metrics
		}
		san := api.SanitizePinnedWidgetSummary(base)
		summaryPtr = &san
	}

	if p.Briefing != nil {
		summaryPtr = &api.PinnedWidgetSummary{Briefing: p.Briefing}
	}
	updated, err := r.store.UpdatePinnedWidget(ctx, widgetID, api.UpdatePinnedWidgetRequest{
		ExpectedUpdatedAt: p.ExpectedUpdatedAt,
		Title:             cleanTitle,
		SizePreset:        normPreset,
		DesktopPinned:     p.DesktopPinned,
		SummaryJSON:       summaryPtr,
	})
	if err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	fresh := r.store.Snapshot()
	return PinnedWidgetMutationResultDTO{
		Widget: toPinnedWidgetItemDTO(updated),
		List:   buildPinnedWidgetListDTO(fresh.PinnedWidgets, fresh.PinnedWidgetsMax, fresh.PinnedWidgetsMaxDesktop, false),
	}, "", nil
}

func (r *Runtime) handlePinnedDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ExpectedUpdatedAt string `json:"expected_updated_at,omitempty"`
		WidgetID          string `json:"widget_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	widgetID := strings.TrimSpace(p.WidgetID)
	if widgetID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: pinned.delete requires widget_id")
	}

	if d := r.demoRef(); d != nil {
		res, code, err := companionDemoFor(d).deletePinnedWidget(widgetID)
		if err != nil {
			return nil, code, err
		}
		return res, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	if err := r.store.DeletePinnedWidget(ctx, widgetID, p.ExpectedUpdatedAt); err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	fresh := r.store.Snapshot()
	return PinnedWidgetDeleteResultDTO{
		DeletedID: widgetID,
		List:      buildPinnedWidgetListDTO(fresh.PinnedWidgets, fresh.PinnedWidgetsMax, fresh.PinnedWidgetsMaxDesktop, false),
	}, "", nil
}

// --- Conversion & Cache Helpers ---

func normalizeBriefingContext(src api.BriefingContextResponse) api.BriefingContextResponse {
	src.AwayRecap = nonNilSlice(src.AwayRecap)
	src.CalendarEvents = nonNilSlice(src.CalendarEvents)
	src.MeetingFollowUps = nonNilSlice(src.MeetingFollowUps)
	src.PocketNotes = nonNilSlice(src.PocketNotes)
	src.Highlights = nonNilSlice(src.Highlights)
	return src
}

func toBriefingSessionDTO(src api.BriefingSessionView) BriefingSessionDTO {
	chapters := make([]BriefingChapterDTO, 0, len(src.Manifest.Chapters))
	for i, ch := range src.Manifest.Chapters {
		idx := ch.Index
		if idx < 0 {
			idx = i
		}
		chapters = append(chapters, BriefingChapterDTO{
			ChapterID:    firstNonEmpty(ch.ChapterID, fmt.Sprintf("ch_%d", idx+1)),
			Index:        idx,
			Title:        strings.TrimSpace(ch.Title),
			Speaker:      strings.TrimSpace(ch.Speaker),
			SpeakerRole:  firstNonEmpty(ch.SpeakerRole, "podcast_host"),
			Text:         strings.TrimSpace(ch.Text),
			StartMs:      ch.StartMs,
			EndMs:        ch.EndMs,
			DurationMs:   ch.DurationMs,
			ContentType:  strings.TrimSpace(ch.ContentType),
			SampleRateHz: ch.SampleRateHz,
		})
	}
	return BriefingSessionDTO{
		Manifest: BriefingManifestDTO{
			ID:                strings.TrimSpace(src.Manifest.ID),
			Title:             strings.TrimSpace(src.Manifest.Title),
			Style:             firstNonEmpty(src.Manifest.Style, api.BriefingStyleDuo),
			GeneratedBy:       strings.TrimSpace(src.Manifest.GeneratedBy),
			CreatedAt:         strings.TrimSpace(src.Manifest.CreatedAt),
			TotalDurationMs:   src.Manifest.TotalDurationMs,
			TargetDurationSec: src.Manifest.TargetDurationSec,
			AudioFormat:       firstNonEmpty(src.Manifest.AudioFormat, api.BriefingAudioFormatScriptOnly),
			Chapters:          chapters,
		},
		Playback: toBriefingPlaybackDTO(src.Playback),
	}
}

func toBriefingPlaybackDTO(src api.BriefingPlaybackState) BriefingPlaybackDTO {
	rate := src.PlaybackRate
	if math.IsNaN(rate) || math.IsInf(rate, 0) || rate <= 0 {
		rate = 1.0
	}
	return BriefingPlaybackDTO{
		Kind:         firstNonEmpty(src.Kind, api.BriefingPlaybackIdle),
		PositionMs:   max(int64(0), src.PositionMs),
		ChapterIndex: max(0, src.ChapterIndex),
		PlaybackRate: rate,
		Reason:       strings.TrimSpace(src.Reason),
		StartedAtMs:  src.StartedAtMs,
		Handoff:      toBriefingHandoffDTO(src.Handoff),
	}
}

func toBriefingHandoffDTO(src *api.BriefingBargeInHandoff) *BriefingBargeInHandoffDTO {
	if src == nil {
		return nil
	}
	return &BriefingBargeInHandoffDTO{
		HandoffID:        strings.TrimSpace(src.HandoffID),
		BriefingID:       strings.TrimSpace(src.BriefingID),
		InterruptedAtMs:  src.InterruptedAtMs,
		ResumePositionMs: src.ResumePositionMs,
		ChapterID:        strings.TrimSpace(src.ChapterID),
		ChapterIndex:     src.ChapterIndex,
		ChapterTitle:     strings.TrimSpace(src.ChapterTitle),
		ChapterSpeaker:   strings.TrimSpace(src.ChapterSpeaker),
		ChapterExcerpt:   strings.TrimSpace(src.ChapterExcerpt),
		UserUtterance:    strings.TrimSpace(src.UserUtterance),
		CreatedAtMs:      src.CreatedAtMs,
	}
}

func toPinnedWidgetItemDTO(w api.PinnedWidget) PinnedWidgetItemDTO {
	san := api.SanitizePinnedWidgetSummary(w.SummaryJSON)
	san.Metrics = nonNilSlice(san.Metrics)
	fallback := api.ExtractPlainTextFromHTMLFragment(w.HTMLFragment, 160)
	createdAt := ""
	if !w.CreatedAt.IsZero() {
		createdAt = w.CreatedAt.UTC().Format(time.RFC3339)
	}
	updatedAt := ""
	if !w.UpdatedAt.IsZero() {
		updatedAt = w.UpdatedAt.UTC().Format(time.RFC3339Nano)
	}
	return PinnedWidgetItemDTO{
		ID:              w.ID,
		TenantID:        w.TenantID,
		OwnerActorID:    w.OwnerActorID,
		SourceRoomID:    w.SourceRoomID,
		SourceMessageID: w.SourceMessageID,
		Title:           api.ScrubPinnedWidgetText(w.Title),
		PlainFallback:   fallback,
		SummaryJSON:     san,
		SizePreset:      string(api.NormalizePinnedWidgetSizePreset(w.SizePreset)),
		DesktopPinned:   w.DesktopPinned,
		CreatedAt:       createdAt,
		UpdatedAt:       updatedAt,
	}
}

func buildPinnedWidgetListDTO(items []api.PinnedWidget, maxWidgets, maxDesktop int, demo bool) PinnedWidgetListResultDTO {
	if maxWidgets <= 0 {
		maxWidgets = api.DefaultMaxPinnedWidgets
	}
	if maxDesktop <= 0 {
		maxDesktop = api.DefaultMaxDesktopPinnedWidgets
	}
	out := make([]PinnedWidgetItemDTO, 0, len(items))
	desktopCount := 0
	for _, w := range items {
		if w.DesktopPinned {
			desktopCount++
		}
		out = append(out, toPinnedWidgetItemDTO(w))
	}
	return PinnedWidgetListResultDTO{
		Items:              out,
		MaxWidgets:         maxWidgets,
		MaxDesktopPinned:   maxDesktop,
		DesktopPinnedCount: desktopCount,
		Demo:               demo,
	}
}

func buildMinimalPinnedCardHTML(title string, summary api.PinnedWidgetSummary) string {
	var b strings.Builder
	b.WriteString(`<section class="linger-card"><h3>`)
	b.WriteString(html.EscapeString(title))
	b.WriteString(`</h3>`)
	if summary.Headline != "" {
		b.WriteString(`<p>`)
		b.WriteString(html.EscapeString(summary.Headline))
		b.WriteString(`</p>`)
	}
	if len(summary.Metrics) > 0 {
		b.WriteString(`<dl>`)
		for _, m := range summary.Metrics {
			b.WriteString(`<dt>`)
			b.WriteString(html.EscapeString(m.Label))
			b.WriteString(`</dt><dd>`)
			b.WriteString(html.EscapeString(m.Value))
			b.WriteString(`</dd>`)
		}
		b.WriteString(`</dl>`)
	}
	b.WriteString(`</section>`)
	return b.String()
}

func isValidRIFFWAV(data []byte) bool {
	return len(data) >= 44 &&
		string(data[0:4]) == "RIFF" &&
		string(data[8:12]) == "WAVE"
}

func normalizeAudioContentType(raw, fallback string) string {
	ct := strings.TrimSpace(raw)
	if ct != "" {
		if parsed, _, err := mime.ParseMediaType(ct); err == nil && parsed != "" {
			ct = parsed
		}
	}
	if ct == "" {
		ct = fallback
	}
	return ct
}

func (r *Runtime) cacheBase64AudioIfPresent(cacheSeed, b64, contentType string) (string, string) {
	trimmed := strings.TrimSpace(b64)
	if trimmed == "" || r.media == nil {
		return "", ""
	}
	if base64.StdEncoding.DecodedLen(len(trimmed)) > maxCompanionInlineAudioBytes {
		return "", ""
	}
	raw, err := base64.StdEncoding.DecodeString(trimmed)
	if err != nil || len(raw) == 0 || len(raw) > maxCompanionInlineAudioBytes {
		return "", ""
	}
	ct := normalizeAudioContentType(contentType, api.BriefingAudioFormatWAV)
	cached, err := r.cacheInlineAudioBytes(cacheSeed, ct, raw)
	if err != nil {
		return "", ""
	}
	return cached.Path, cached.Mime
}

func (r *Runtime) cacheInlineAudioBytes(cacheSeed, contentType string, raw []byte) (MediaFetchResult, error) {
	m := r.media
	if m == nil {
		return MediaFetchResult{}, errors.New("corebridge: media cache unavailable")
	}
	sum := sha256.Sum256([]byte("companion-inline-audio\x00" + cacheSeed + "\x00" + strconv.Itoa(len(raw))))
	key := hex.EncodeToString(sum[:])

	unlock := m.acquireKeyLock(key)
	defer unlock()

	metaDir := filepath.Join(m.dir, "meta")
	metaPath := filepath.Join(metaDir, key+".meta")

	m.clearMu.RLock()
	startGen := m.gen
	var prevPath string
	if existing, ok := m.findCachedLocked(key, metaPath); ok {
		m.clearMu.RUnlock()
		return existing, nil
	}
	m.clearMu.RUnlock()

	ext := audioMediaExtension(contentType, "/reply.wav")
	res, _, err := writeCachedBytes(m, key, ext, contentType, raw, startGen, prevPath, metaDir, metaPath)
	return res, err
}

func isCompanionNotFoundError(err error) bool {
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		return apiErr.StatusCode == http.StatusNotFound
	}
	return false
}

func classifyCompanionErrorCode(err error) string {
	if err == nil {
		return ""
	}
	if api.IsHostUnreachableError(err) {
		return "HOST_OFFLINE"
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		if code := strings.ToUpper(strings.TrimSpace(apiErr.Code)); code != "" {
			return code
		}
		switch apiErr.StatusCode {
		case http.StatusNotFound:
			return "NOT_FOUND"
		case http.StatusConflict:
			return "CONFLICT"
		case http.StatusForbidden:
			return "FORBIDDEN"
		case http.StatusBadRequest:
			return "INVALID_PAYLOAD"
		case http.StatusRequestEntityTooLarge:
			return "PAYLOAD_TOO_LARGE"
		}
	}
	return classifyErrorCode(err)
}

// synthesizeBriefingChapterDemoWAV creates a distinct, pleasant 16-bit mono PCM WAV
// chime sequence per chapter index so Android MediaPlayer plays smoothly in Demo Mode.
func synthesizeBriefingChapterDemoWAV(chapterIndex int) []byte {
	const (
		sampleRate = 16000
		durationMs = 2400
	)
	chordTable := [][]float64{
		{392.00, 493.88, 587.33}, // G4 - B4 - D5
		{440.00, 554.37, 659.25}, // A4 - C#5 - E5
		{349.23, 440.00, 523.25}, // F4 - A4 - C5
		{523.25, 659.25, 783.99}, // C5 - E5 - G5
	}
	idx := chapterIndex
	if idx < 0 {
		idx = 0
	}
	notes := chordTable[idx%len(chordTable)]
	numSamples := (sampleRate * durationMs) / 1000
	dataSize := numSamples * 2

	var buf bytes.Buffer
	buf.Grow(44 + dataSize)

	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+dataSize))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1)) // PCM
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1)) // mono
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate*2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(dataSize))

	segLen := max(1, numSamples/len(notes))
	for i := 0; i < numSamples; i++ {
		seg := i / segLen
		if seg >= len(notes) {
			seg = len(notes) - 1
		}
		local := i - seg*segLen
		env := math.Sin(math.Pi * float64(local) / float64(segLen))
		t := float64(i) / float64(sampleRate)
		freq := notes[seg]
		wave := 0.72*math.Sin(2*math.Pi*freq*t) + 0.28*math.Sin(2*math.Pi*freq*1.5*t)
		sample := int16(wave * env * 6200)
		_ = binary.Write(&buf, binary.LittleEndian, sample)
	}
	return buf.Bytes()
}

// --- Demo Mode State (isolated from demo.go) ---

var (
	companionDemoRegistryMu sync.Mutex
	companionDemoRegistry   = map[*demoState]*companionSurfacesDemoState{}
)

type companionSurfacesDemoState struct {
	mu           sync.Mutex
	context      api.BriefingContextResponse
	session      BriefingSessionDTO
	pendingAsks  []QuickTalkPendingItemDTO
	widgets      []api.PinnedWidget
	briefingSeq  int
	quickTalkSeq int
	widgetSeq    int
}

func companionDemoFor(d *demoState) *companionSurfacesDemoState {
	companionDemoRegistryMu.Lock()
	defer companionDemoRegistryMu.Unlock()
	if existing, ok := companionDemoRegistry[d]; ok {
		return existing
	}
	created := newCompanionSurfacesDemoState()
	companionDemoRegistry[d] = created
	return created
}

func newCompanionSurfacesDemoState() *companionSurfacesDemoState {
	now := time.Now().UTC().Truncate(time.Minute)
	dateLabel := now.Format("Mon, Jan 2")

	ctxResp := api.BriefingContextResponse{
		DateLabel:    dateLabel,
		ListenerName: "Alex",
		AwayRecap: []api.BriefingAwayRecapItem{
			{
				RoomName:      "Acme Q4 Deal",
				Summary:       "Pricing rollout reconciled at +4.2% gross margin; awaiting final approval.",
				UnreadCount:   3,
				HighlightedBy: "Scout",
			},
			{
				RoomName:      "Release Ops",
				Summary:       "Android 16 KB page alignment check passed across arm64-v8a libraries.",
				UnreadCount:   1,
				HighlightedBy: "Release Ops",
			},
		},
		CalendarEvents: []api.BriefingCalendarEvent{
			{
				Title:     "Mobile Hybrid v2 Cutover Review",
				StartTime: "10:00",
				EndTime:   "10:45",
				Location:  "Studio Room A",
				Attendees: []string{"Alex", "Scout", "Release Ops"},
			},
			{
				Title:     "Q4 Pricing Sign-off",
				StartTime: "14:30",
				EndTime:   "15:00",
				Location:  "Meet",
			},
		},
		MeetingFollowUps: []api.BriefingMeetingFollowUp{
			{
				MeetingTitle: "Android Release Sync",
				Action:       "Confirm zero GMS dependency for offline QR pairing",
				Owner:        "Alex",
				DueAt:        "Today 17:00",
				Status:       "open",
			},
		},
		PocketNotes: []api.BriefingPocketNote{
			{
				ID:        "pn_demo_1",
				Title:     "Commute idea: QuickTalk latency",
				Content:   "Keep audio staging inside app cache_dir and pre-warm connection.",
				CreatedAt: now.Add(-2 * time.Hour).Format(time.RFC3339),
			},
		},
		Highlights: []api.BriefingHighlight{
			{
				Source:     "CI Pipeline",
				Summary:    "All corebridge race tests green on main.",
				Importance: "high",
			},
			{
				Source:     "Another Me",
				Summary:    "Two routine approvals ready in Live.",
				Importance: "normal",
			},
		},
		Counts: api.BriefingContextCounts{
			AwayRecap:        2,
			CalendarEvents:   2,
			MeetingFollowUps: 1,
			PocketNotes:      1,
			Highlights:       2,
		},
	}

	st := &companionSurfacesDemoState{
		context:     ctxResp,
		briefingSeq: 1,
		widgetSeq:   3,
		widgets: []api.PinnedWidget{
			{
				ID:              "pw_demo_release",
				TenantID:        demoTenantID,
				OwnerActorID:    "act_alex",
				SourceRoomID:    "room_release",
				SourceMessageID: "msg_rel_2",
				Title:           "Android Hybrid v2 Release",
				HTMLFragment:    "<div><h3>Android Hybrid v2 Release</h3><p>16 KB alignment and CI checks green</p></div>",
				SummaryJSON: api.PinnedWidgetSummary{
					Headline: "All arm64-v8a native libraries pass 16 KB ELF alignment and race checks.",
					Metrics: []api.PinnedWidgetSummaryMetric{
						{Label: "CI Checks", Value: "14/14", Tone: api.PinnedWidgetMetricPositive},
						{Label: "APK Delta", Value: "-1.8 MB", Tone: api.PinnedWidgetMetricPositive},
						{Label: "Open Blockers", Value: "1", Tone: api.PinnedWidgetMetricWarning},
						{Label: "Target Cut", Value: "Fri 16:00", Tone: api.PinnedWidgetMetricNeutral},
					},
					UpdatedLabel: "2m ago",
				},
				SizePreset:    api.PinnedWidgetSizeWide,
				DesktopPinned: true,
				CreatedAt:     now.Add(-6 * time.Hour),
				UpdatedAt:     now.Add(-2 * time.Minute),
			},
			{
				ID:              "pw_demo_deal",
				TenantID:        demoTenantID,
				OwnerActorID:    "act_alex",
				SourceRoomID:    "room_acme",
				SourceMessageID: "msg_acme_1",
				Title:           "Acme Q4 Margin Tracker",
				HTMLFragment:    "<div><h3>Acme Q4 Margin Tracker</h3><p>Starter tier holds +4.2% margin</p></div>",
				SummaryJSON: api.PinnedWidgetSummary{
					Headline: "Reconciled pricing sheet with Android distribution overhead included.",
					Metrics: []api.PinnedWidgetSummaryMetric{
						{Label: "Gross Margin", Value: "+4.2%", Tone: api.PinnedWidgetMetricPositive},
						{Label: "Approvals", Value: "2 left", Tone: api.PinnedWidgetMetricNeutral},
					},
					UpdatedLabel: "9m ago",
				},
				SizePreset:    api.PinnedWidgetSizeMedium,
				DesktopPinned: true,
				CreatedAt:     now.Add(-12 * time.Hour),
				UpdatedAt:     now.Add(-9 * time.Minute),
			},
			{
				ID:              "pw_demo_oncall",
				TenantID:        demoTenantID,
				OwnerActorID:    "act_alex",
				SourceRoomID:    "room_scout",
				SourceMessageID: "msg_scout_2",
				Title:           "Mac Studio Relay Health",
				HTMLFragment:    "<div><h3>Mac Studio Relay Health</h3><p>LAN direct route active</p></div>",
				SummaryJSON: api.PinnedWidgetSummary{
					Headline: "Direct LAN route preferred; fallback relay warm.",
					Metrics: []api.PinnedWidgetSummaryMetric{
						{Label: "Latency", Value: "12 ms", Tone: api.PinnedWidgetMetricPositive},
						{Label: "Error Rate", Value: "0.02%", Tone: api.PinnedWidgetMetricDanger},
					},
					UpdatedLabel: "18m ago",
				},
				SizePreset:    api.PinnedWidgetSizeCompact,
				DesktopPinned: false,
				CreatedAt:     now.Add(-24 * time.Hour),
				UpdatedAt:     now.Add(-18 * time.Minute),
			},
		},
	}
	st.session = st.buildDemoSessionLocked(api.BriefingStyleDuo, defaultBriefingDurationSec, true, now)
	return st
}

func (s *companionSurfacesDemoState) buildDemoSessionLocked(style string, targetDur int, synth bool, now time.Time) BriefingSessionDTO {
	audioFormat := api.BriefingAudioFormatWAV
	if !synth {
		audioFormat = api.BriefingAudioFormatScriptOnly
	}
	coHostSpeaker := "Maya"
	coHostRole := "co_host"
	title := "Morning Commute Briefing (Duo)"
	if style == api.BriefingStyleSolo {
		coHostSpeaker = "Scout"
		coHostRole = "podcast_host"
		title = "Morning Commute Briefing (Solo)"
	}

	chapters := []BriefingChapterDTO{
		{
			ChapterID:    fmt.Sprintf("ch_demo_%d_1", s.briefingSeq),
			Index:        0,
			Title:        "While You Were Away",
			Speaker:      "Scout",
			SpeakerRole:  "podcast_host",
			Text:         "Good morning Alex. **Acme Q4 Deal** reconciled at **+4.2% gross margin**, and **Release Ops** confirmed every `arm64-v8a` library passes 16 KB page alignment.",
			StartMs:      0,
			EndMs:        2400,
			DurationMs:   2400,
			ContentType:  audioFormat,
			SampleRateHz: 16000,
		},
		{
			ChapterID:    fmt.Sprintf("ch_demo_%d_2", s.briefingSeq),
			Index:        1,
			Title:        "Calendar & Decisions",
			Speaker:      coHostSpeaker,
			SpeakerRole:  coHostRole,
			Text:         "Your **10:00 Hybrid v2 Cutover Review** is up first in Studio Room A.\n\n- Review the two pending runtime approvals in **Live**\n- Sign off on the **14:30 Q4 Pricing** deck",
			StartMs:      2400,
			EndMs:        4800,
			DurationMs:   2400,
			ContentType:  audioFormat,
			SampleRateHz: 16000,
		},
		{
			ChapterID:    fmt.Sprintf("ch_demo_%d_3", s.briefingSeq),
			Index:        2,
			Title:        "Pocket Notes & Next Steps",
			Speaker:      "Another Me",
			SpeakerRole:  "another_me",
			Text:         "Your pocket note on **QuickTalk latency** is linked to the mobile checklist. Say the word if you want me to open a follow-up thread in **Scout**.",
			StartMs:      4800,
			EndMs:        7200,
			DurationMs:   2400,
			ContentType:  audioFormat,
			SampleRateHz: 16000,
		},
	}

	return BriefingSessionDTO{
		Manifest: BriefingManifestDTO{
			ID:                fmt.Sprintf("brief_demo_%d", s.briefingSeq),
			Title:             title,
			Style:             style,
			GeneratedBy:       "demo-voice-companion",
			CreatedAt:         now.Format(time.RFC3339),
			TotalDurationMs:   7200,
			TargetDurationSec: targetDur,
			AudioFormat:       audioFormat,
			Chapters:          chapters,
		},
		Playback: BriefingPlaybackDTO{
			Kind:         api.BriefingPlaybackPaused,
			PositionMs:   0,
			ChapterIndex: 0,
			PlaybackRate: 1.0,
		},
	}
}

func (s *companionSurfacesDemoState) latestBriefing() BriefingLatestResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	ctxCopy := normalizeBriefingContext(s.context)
	sessCopy := cloneDemoBriefingSession(s.session)
	return BriefingLatestResultDTO{
		Context: &ctxCopy,
		Session: &sessCopy,
		Demo:    true,
	}
}

func (s *companionSurfacesDemoState) generateBriefing(style string, targetDur int, synth bool) BriefingGenerateResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.briefingSeq++
	s.session = s.buildDemoSessionLocked(style, targetDur, synth, time.Now().UTC())
	ctxCopy := normalizeBriefingContext(s.context)
	sessCopy := cloneDemoBriefingSession(s.session)
	return BriefingGenerateResultDTO{
		Context: &ctxCopy,
		Session: sessCopy,
		Demo:    true,
	}
}

func (s *companionSurfacesDemoState) controlPlayback(briefingID string, cmd api.BriefingPlaybackCommand) BriefingControlResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	pb := &s.session.Playback
	chapterCount := len(s.session.Manifest.Chapters)
	switch cmd.Action {
	case "play", "resume":
		pb.Kind = api.BriefingPlaybackPlaying
		pb.Handoff = nil
	case "pause":
		pb.Kind = api.BriefingPlaybackPaused
	case "chapter":
		if cmd.ChapterIndex != nil && chapterCount > 0 {
			idx := *cmd.ChapterIndex
			if idx < 0 {
				idx = 0
			}
			if idx >= chapterCount {
				idx = chapterCount - 1
			}
			pb.ChapterIndex = idx
			pb.PositionMs = s.session.Manifest.Chapters[idx].StartMs
		}
	case "rate":
		if cmd.PlaybackRate != nil {
			r := *cmd.PlaybackRate
			if r < 0.75 {
				r = 0.75
			}
			if r > 2.0 {
				r = 2.0
			}
			pb.PlaybackRate = r
		}
	case "seek":
		if cmd.PositionMs != nil {
			pos := *cmd.PositionMs
			if pos < 0 {
				pos = 0
			}
			if s.session.Manifest.TotalDurationMs > 0 && pos > s.session.Manifest.TotalDurationMs {
				pos = s.session.Manifest.TotalDurationMs
			}
			pb.PositionMs = pos
		}
	case "barge_in":
		pb.Kind = api.BriefingPlaybackHandedOff
		chTitle := ""
		chSpeaker := ""
		chID := ""
		if pb.ChapterIndex >= 0 && pb.ChapterIndex < chapterCount {
			ch := s.session.Manifest.Chapters[pb.ChapterIndex]
			chTitle = ch.Title
			chSpeaker = ch.Speaker
			chID = ch.ChapterID
		}
		pb.Handoff = &BriefingBargeInHandoffDTO{
			HandoffID:        fmt.Sprintf("ho_demo_%d", time.Now().UnixNano()),
			BriefingID:       firstNonEmpty(briefingID, s.session.Manifest.ID),
			InterruptedAtMs:  pb.PositionMs,
			ResumePositionMs: max(int64(0), pb.PositionMs-2000),
			ChapterID:        chID,
			ChapterIndex:     pb.ChapterIndex,
			ChapterTitle:     chTitle,
			ChapterSpeaker:   chSpeaker,
			UserUtterance:    cmd.Utterance,
			CreatedAtMs:      time.Now().UnixMilli(),
		}
	case "complete_handoff":
		if cmd.Resume != nil && *cmd.Resume {
			pb.Kind = api.BriefingPlaybackPlaying
		} else {
			pb.Kind = api.BriefingPlaybackPaused
		}
		pb.Handoff = nil
	}
	return BriefingControlResultDTO{
		Playback: s.session.Playback,
		Handoff:  s.session.Playback.Handoff,
		Demo:     true,
	}
}

func (s *companionSurfacesDemoState) bargeIn(briefingID, chapterTitle, utterance string) BriefingBargeInResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.quickTalkSeq++
	if chapterTitle == "" && s.session.Playback.ChapterIndex >= 0 && s.session.Playback.ChapterIndex < len(s.session.Manifest.Chapters) {
		chapterTitle = s.session.Manifest.Chapters[s.session.Playback.ChapterIndex].Title
	}
	s.session.Playback.Kind = api.BriefingPlaybackHandedOff
	ack := fmt.Sprintf("Got it - noted during **%s**. I posted \"%s\" to **Scout** and queued the follow-up so you can keep listening.", firstNonEmpty(chapterTitle, "your briefing"), utterance)
	return BriefingBargeInResultDTO{
		RoomID:              "room_scout",
		MessageID:           fmt.Sprintf("msg_bargein_demo_%d", s.quickTalkSeq),
		RunID:               fmt.Sprintf("run_bargein_demo_%d", s.quickTalkSeq),
		AcknowledgementText: ack,
		Utterance:           utterance,
		ChapterTitle:        chapterTitle,
		Demo:                true,
	}
}

func (s *companionSurfacesDemoState) transcribeQuickTalk(wavData []byte, lang string) QuickTalkTranscribeResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.quickTalkSeq++
	samples := []string{
		"What approvals are waiting for me before the 10 AM cutover review?",
		"Summarize the Acme Q4 margin update from Scout.",
		"Check if the Android 16 KB alignment build is green.",
	}
	// Estimate duration from 16 kHz mono 16-bit PCM WAV payload.
	pcmBytes := max(0, len(wavData)-44)
	durMs := int64(pcmBytes) * 1000 / (16000 * 2)
	if durMs <= 0 {
		durMs = 1200
	}
	return QuickTalkTranscribeResultDTO{
		Transcript: samples[(s.quickTalkSeq-1)%len(samples)],
		DurationMs: durMs,
		Language:   firstNonEmpty(lang, "en"),
		Demo:       true,
	}
}

func (s *companionSurfacesDemoState) submitQuickAsk(utterance, _ string) QuickTalkSubmitResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.quickTalkSeq++
	reply := fmt.Sprintf("Checked your Studio Mac for \"%s\": **CI checks are green**, the Acme Q4 sheet holds **+4.2%% margin**, and one runtime approval is waiting in **Scout**.", utterance)
	return QuickTalkSubmitResultDTO{
		Status:       api.QuickAskStatusAnswered,
		RoomID:       "room_scout",
		MessageID:    fmt.Sprintf("msg_qt_demo_%d", s.quickTalkSeq),
		RunID:        fmt.Sprintf("run_qt_demo_%d", s.quickTalkSeq),
		ReplyText:    reply,
		PendingCount: len(s.pendingAsks),
		Demo:         true,
	}
}

func (s *companionSurfacesDemoState) pendingQuickAsks() QuickTalkPendingResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	items := append([]QuickTalkPendingItemDTO(nil), s.pendingAsks...)
	if items == nil {
		items = []QuickTalkPendingItemDTO{}
	}
	return QuickTalkPendingResultDTO{
		Items:    items,
		Count:    len(items),
		CanFlush: true,
		Demo:     true,
	}
}

func (s *companionSurfacesDemoState) flushQuickAsks() QuickTalkFlushResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	flushed := len(s.pendingAsks)
	s.pendingAsks = nil
	return QuickTalkFlushResultDTO{
		Flushed:   flushed,
		Remaining: 0,
		Items:     []QuickTalkPendingItemDTO{},
		Demo:      true,
	}
}

func (s *companionSurfacesDemoState) listPinnedWidgets() PinnedWidgetListResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return buildPinnedWidgetListDTO(s.widgets, api.DefaultMaxPinnedWidgets, api.DefaultMaxDesktopPinnedWidgets, true)
}

func (s *companionSurfacesDemoState) createPinnedWidget(
	roomID, msgID, title, htmlFrag string,
	summary api.PinnedWidgetSummary,
	preset api.PinnedWidgetSizePreset,
	desktopPinned bool,
) (PinnedWidgetMutationResultDTO, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.widgets) >= api.DefaultMaxPinnedWidgets {
		return PinnedWidgetMutationResultDTO{}, "PINNED_WIDGET_LIMIT_REACHED", errors.New("maximum pinned live cards reached")
	}
	if desktopPinned && countDemoDesktopPinned(s.widgets) >= api.DefaultMaxDesktopPinnedWidgets {
		return PinnedWidgetMutationResultDTO{}, "DESKTOP_PIN_LIMIT_REACHED", errors.New("maximum desktop floating live cards reached")
	}
	s.widgetSeq++
	now := time.Now().UTC()
	created := api.PinnedWidget{
		ID:              fmt.Sprintf("pw_demo_%d", s.widgetSeq),
		TenantID:        demoTenantID,
		OwnerActorID:    "act_alex",
		SourceRoomID:    roomID,
		SourceMessageID: msgID,
		Title:           title,
		HTMLFragment:    htmlFrag,
		SummaryJSON:     summary,
		SizePreset:      preset,
		DesktopPinned:   desktopPinned,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	s.widgets = append([]api.PinnedWidget{created}, s.widgets...)
	return PinnedWidgetMutationResultDTO{
		Widget: toPinnedWidgetItemDTO(created),
		List:   buildPinnedWidgetListDTO(s.widgets, api.DefaultMaxPinnedWidgets, api.DefaultMaxDesktopPinnedWidgets, true),
		Demo:   true,
	}, "", nil
}

func (s *companionSurfacesDemoState) updatePinnedWidget(
	widgetID string,
	title, headline *string,
	preset *api.PinnedWidgetSizePreset,
	desktopPinned *bool,
	metrics *[]api.PinnedWidgetSummaryMetric,
) (PinnedWidgetMutationResultDTO, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i, w := range s.widgets {
		if w.ID == widgetID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return PinnedWidgetMutationResultDTO{}, "NOT_FOUND", fmt.Errorf("corebridge: pinned widget %q not found", widgetID)
	}
	cur := s.widgets[idx]
	if desktopPinned != nil && *desktopPinned && !cur.DesktopPinned &&
		countDemoDesktopPinned(s.widgets) >= api.DefaultMaxDesktopPinnedWidgets {
		return PinnedWidgetMutationResultDTO{}, "DESKTOP_PIN_LIMIT_REACHED", errors.New("maximum desktop floating live cards reached")
	}
	if title != nil {
		cur.Title = *title
	}
	if preset != nil {
		cur.SizePreset = *preset
	}
	if desktopPinned != nil {
		cur.DesktopPinned = *desktopPinned
	}
	if headline != nil || metrics != nil {
		sum := cur.SummaryJSON
		if headline != nil {
			sum.Headline = *headline
		}
		if metrics != nil {
			sum.Metrics = append([]api.PinnedWidgetSummaryMetric(nil), (*metrics)...)
		}
		sum.UpdatedLabel = "Just now"
		cur.SummaryJSON = api.SanitizePinnedWidgetSummary(sum)
	}
	cur.UpdatedAt = time.Now().UTC()
	s.widgets[idx] = cur
	return PinnedWidgetMutationResultDTO{
		Widget: toPinnedWidgetItemDTO(cur),
		List:   buildPinnedWidgetListDTO(s.widgets, api.DefaultMaxPinnedWidgets, api.DefaultMaxDesktopPinnedWidgets, true),
		Demo:   true,
	}, "", nil
}

func (s *companionSurfacesDemoState) deletePinnedWidget(widgetID string) (PinnedWidgetDeleteResultDTO, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i, w := range s.widgets {
		if w.ID == widgetID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return PinnedWidgetDeleteResultDTO{}, "NOT_FOUND", fmt.Errorf("corebridge: pinned widget %q not found", widgetID)
	}
	s.widgets = append(s.widgets[:idx], s.widgets[idx+1:]...)
	return PinnedWidgetDeleteResultDTO{
		DeletedID: widgetID,
		List:      buildPinnedWidgetListDTO(s.widgets, api.DefaultMaxPinnedWidgets, api.DefaultMaxDesktopPinnedWidgets, true),
		Demo:      true,
	}, "", nil
}

func countDemoDesktopPinned(items []api.PinnedWidget) int {
	n := 0
	for _, w := range items {
		if w.DesktopPinned {
			n++
		}
	}
	return n
}

func cloneDemoBriefingSession(src BriefingSessionDTO) BriefingSessionDTO {
	cp := src
	cp.Manifest.Chapters = append([]BriefingChapterDTO(nil), src.Manifest.Chapters...)
	if src.Playback.Handoff != nil {
		ho := *src.Playback.Handoff
		cp.Playback.Handoff = &ho
	}
	return cp
}
