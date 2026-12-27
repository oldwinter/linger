package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

const (
	// MaxBriefingChapterAudioBytes caps single-chapter WAV downloads to protect mobile memory.
	MaxBriefingChapterAudioBytes int64 = 24 << 20

	// BriefingStyleSolo produces a single-host commute briefing script.
	BriefingStyleSolo = "solo"
	// BriefingStyleDuo produces a two-host conversational commute briefing script.
	BriefingStyleDuo = "duo"

	// BriefingAudioFormatWAV indicates synthesized binary WAV audio is available per chapter.
	BriefingAudioFormatWAV = "audio/wav"
	// BriefingAudioFormatScriptOnly indicates no synthesized audio is attached to the briefing.
	BriefingAudioFormatScriptOnly = "script_only"

	// Playback state kinds emitted by the Voice Companion service.
	BriefingPlaybackIdle      = "idle"
	BriefingPlaybackPlaying   = "playing"
	BriefingPlaybackPaused    = "paused"
	BriefingPlaybackHandedOff = "handed_off"
	BriefingPlaybackCompleted = "completed"
)

// BriefingAwayRecapItem describes one unread room summary in the aggregated briefing context.
type BriefingAwayRecapItem struct {
	RoomName      string `json:"room_name"`
	Summary       string `json:"summary"`
	UnreadCount   int    `json:"unread_count,omitempty"`
	HighlightedBy string `json:"highlighted_by,omitempty"`
}

// BriefingCalendarEvent describes one upcoming calendar event in the aggregated briefing context.
type BriefingCalendarEvent struct {
	Title     string   `json:"title"`
	StartTime string   `json:"start_time"`
	EndTime   string   `json:"end_time,omitempty"`
	Location  string   `json:"location,omitempty"`
	Attendees []string `json:"attendees,omitempty"`
	Notes     string   `json:"notes,omitempty"`
}

// BriefingMeetingFollowUp describes one open meeting action item in the briefing context.
type BriefingMeetingFollowUp struct {
	MeetingTitle string `json:"meeting_title"`
	Action       string `json:"action"`
	Owner        string `json:"owner,omitempty"`
	DueAt        string `json:"due_at,omitempty"`
	Status       string `json:"status,omitempty"`
}

// BriefingPocketNote describes one pocket note entry in the briefing context.
type BriefingPocketNote struct {
	ID        string `json:"id,omitempty"`
	Title     string `json:"title,omitempty"`
	Content   string `json:"content"`
	CreatedAt string `json:"created_at,omitempty"`
}

// BriefingHighlight describes one cross-source highlight in the briefing context.
type BriefingHighlight struct {
	Source     string `json:"source"`
	Summary    string `json:"summary"`
	Importance string `json:"importance,omitempty"`
}

// BriefingContextCounts summarizes item counts across all five briefing context categories.
type BriefingContextCounts struct {
	AwayRecap        int `json:"away_recap"`
	CalendarEvents   int `json:"calendar_events"`
	MeetingFollowUps int `json:"meeting_follow_ups"`
	PocketNotes      int `json:"pocket_notes"`
	Highlights       int `json:"highlights"`
}

// BriefingContextResponse matches GET /v0/tenants/{tenantId}/voice-companion/briefing-context.
type BriefingContextResponse struct {
	DateLabel        string                    `json:"date_label"`
	ListenerName     string                    `json:"listener_name,omitempty"`
	AwayRecap        []BriefingAwayRecapItem   `json:"away_recap"`
	CalendarEvents   []BriefingCalendarEvent   `json:"calendar_events"`
	MeetingFollowUps []BriefingMeetingFollowUp `json:"meeting_follow_ups"`
	PocketNotes      []BriefingPocketNote      `json:"pocket_notes"`
	Highlights       []BriefingHighlight       `json:"highlights"`
	Counts           BriefingContextCounts     `json:"counts"`
}

// BriefingInputAwayRecapItem is the camelCase away-recap element for POST /v1/voice-companion/briefings/generate.
type BriefingInputAwayRecapItem struct {
	RoomName      string `json:"roomName"`
	Summary       string `json:"summary"`
	UnreadCount   *int   `json:"unreadCount,omitempty"`
	HighlightedBy string `json:"highlightedBy,omitempty"`
}

// BriefingInputCalendarEvent is the camelCase calendar event element for briefing generation.
type BriefingInputCalendarEvent struct {
	Title     string   `json:"title"`
	StartTime string   `json:"startTime"`
	EndTime   string   `json:"endTime,omitempty"`
	Location  string   `json:"location,omitempty"`
	Attendees []string `json:"attendees,omitempty"`
	Notes     string   `json:"notes,omitempty"`
}

// BriefingInputMeetingFollowUp is the camelCase meeting follow-up element for briefing generation.
type BriefingInputMeetingFollowUp struct {
	MeetingTitle string `json:"meetingTitle"`
	Action       string `json:"action"`
	Owner        string `json:"owner,omitempty"`
	DueAt        string `json:"dueAt,omitempty"`
	Status       string `json:"status,omitempty"`
}

// BriefingInputPocketNote is the camelCase pocket note element for briefing generation.
type BriefingInputPocketNote struct {
	ID        string `json:"id,omitempty"`
	Title     string `json:"title,omitempty"`
	Content   string `json:"content"`
	CreatedAt string `json:"createdAt,omitempty"`
}

// BriefingInputHighlight is the camelCase highlight element for briefing generation.
type BriefingInputHighlight struct {
	Source     string `json:"source"`
	Summary    string `json:"summary"`
	Importance string `json:"importance,omitempty"`
}

// BriefingInput is the camelCase briefing generator input matching Voice Companion's schema.
type BriefingInput struct {
	DateLabel        string                         `json:"dateLabel,omitempty"`
	ListenerName     string                         `json:"listenerName,omitempty"`
	AwayRecap        []BriefingInputAwayRecapItem   `json:"awayRecap"`
	CalendarEvents   []BriefingInputCalendarEvent   `json:"calendarEvents"`
	MeetingFollowUps []BriefingInputMeetingFollowUp `json:"meetingFollowUps"`
	PocketNotes      []BriefingInputPocketNote      `json:"pocketNotes"`
	Highlights       []BriefingInputHighlight       `json:"highlights"`
}

// ToBriefingInput converts a snake_case BriefingContextResponse into a camelCase BriefingInput
// with non-nil slices ready for POST /v1/voice-companion/briefings/generate.
func (r BriefingContextResponse) ToBriefingInput() BriefingInput {
	away := make([]BriefingInputAwayRecapItem, 0, len(r.AwayRecap))
	for _, item := range r.AwayRecap {
		entry := BriefingInputAwayRecapItem{
			RoomName:      item.RoomName,
			Summary:       item.Summary,
			HighlightedBy: item.HighlightedBy,
		}
		if item.UnreadCount > 0 {
			cnt := item.UnreadCount
			entry.UnreadCount = &cnt
		}
		away = append(away, entry)
	}

	cal := make([]BriefingInputCalendarEvent, 0, len(r.CalendarEvents))
	for _, ev := range r.CalendarEvents {
		var attendees []string
		if len(ev.Attendees) > 0 {
			attendees = append([]string(nil), ev.Attendees...)
		}
		cal = append(cal, BriefingInputCalendarEvent{
			Title:     ev.Title,
			StartTime: ev.StartTime,
			EndTime:   ev.EndTime,
			Location:  ev.Location,
			Attendees: attendees,
			Notes:     ev.Notes,
		})
	}

	followUps := make([]BriefingInputMeetingFollowUp, 0, len(r.MeetingFollowUps))
	for _, fu := range r.MeetingFollowUps {
		followUps = append(followUps, BriefingInputMeetingFollowUp{
			MeetingTitle: fu.MeetingTitle,
			Action:       fu.Action,
			Owner:        fu.Owner,
			DueAt:        fu.DueAt,
			Status:       fu.Status,
		})
	}

	notes := make([]BriefingInputPocketNote, 0, len(r.PocketNotes))
	for _, n := range r.PocketNotes {
		notes = append(notes, BriefingInputPocketNote{
			ID:        n.ID,
			Title:     n.Title,
			Content:   n.Content,
			CreatedAt: n.CreatedAt,
		})
	}

	highlights := make([]BriefingInputHighlight, 0, len(r.Highlights))
	for _, h := range r.Highlights {
		highlights = append(highlights, BriefingInputHighlight{
			Source:     h.Source,
			Summary:    h.Summary,
			Importance: h.Importance,
		})
	}

	return BriefingInput{
		DateLabel:        r.DateLabel,
		ListenerName:     r.ListenerName,
		AwayRecap:        away,
		CalendarEvents:   cal,
		MeetingFollowUps: followUps,
		PocketNotes:      notes,
		Highlights:       highlights,
	}
}

// GenerateBriefingRequest is the body for POST /v1/voice-companion/briefings/generate.
type GenerateBriefingRequest struct {
	Style             string        `json:"style,omitempty"`
	TargetDurationSec int           `json:"targetDurationSec,omitempty"`
	SynthesizeAudio   *bool         `json:"synthesizeAudio,omitempty"`
	Input             BriefingInput `json:"input"`
}

// BriefingVoiceAssignmentsSummary identifies assigned cloned voice profile IDs.
type BriefingVoiceAssignmentsSummary struct {
	HostProfileID      *string `json:"hostProfileId,omitempty"`
	CoHostProfileID    *string `json:"coHostProfileId,omitempty"`
	AnotherMeProfileID *string `json:"anotherMeProfileId,omitempty"`
}

// BriefingChapterManifest describes one chapter in a commute briefing podcast manifest.
type BriefingChapterManifest struct {
	ChapterID      string  `json:"chapterId"`
	Index          int     `json:"index"`
	Title          string  `json:"title"`
	Speaker        string  `json:"speaker"`
	SpeakerRole    string  `json:"speakerRole"`
	VoiceProfileID *string `json:"voiceProfileId,omitempty"`
	Text           string  `json:"text"`
	StartMs        int64   `json:"startMs"`
	EndMs          int64   `json:"endMs"`
	DurationMs     int64   `json:"durationMs"`
	AudioBase64    string  `json:"audioBase64,omitempty"`
	ContentType    string  `json:"contentType,omitempty"`
	SampleRateHz   int     `json:"sampleRateHz,omitempty"`
}

// BriefingPodcastManifest matches the camelCase podcast manifest from apps/voice-runtime.
type BriefingPodcastManifest struct {
	ID                string                           `json:"id"`
	Title             string                           `json:"title"`
	Style             string                           `json:"style"`
	GeneratedBy       string                           `json:"generatedBy"`
	CreatedAt         string                           `json:"createdAt"`
	TotalDurationMs   int64                            `json:"totalDurationMs"`
	TargetDurationSec int                              `json:"targetDurationSec"`
	AudioFormat       string                           `json:"audioFormat"`
	VoiceProfiles     *BriefingVoiceAssignmentsSummary `json:"voiceProfiles,omitempty"`
	Chapters          []BriefingChapterManifest        `json:"chapters"`
}

// BriefingBargeInHandoff captures server playback handoff metadata during a barge-in.
type BriefingBargeInHandoff struct {
	HandoffID            string  `json:"handoffId"`
	BriefingID           string  `json:"briefingId"`
	TargetVoiceProfileID *string `json:"targetVoiceProfileId,omitempty"`
	InterruptedAtMs      int64   `json:"interruptedAtMs"`
	ResumePositionMs     int64   `json:"resumePositionMs"`
	ChapterID            string  `json:"chapterId"`
	ChapterIndex         int     `json:"chapterIndex"`
	ChapterTitle         string  `json:"chapterTitle"`
	ChapterSpeaker       string  `json:"chapterSpeaker"`
	ChapterExcerpt       string  `json:"chapterExcerpt"`
	UserUtterance        string  `json:"userUtterance"`
	CreatedAtMs          int64   `json:"createdAtMs"`
}

// BriefingPlaybackState mirrors Voice Companion's playback state projection.
type BriefingPlaybackState struct {
	Kind         string                  `json:"kind"`
	PositionMs   int64                   `json:"positionMs"`
	ChapterIndex int                     `json:"chapterIndex"`
	PlaybackRate float64                 `json:"playbackRate"`
	Reason       string                  `json:"reason,omitempty"`
	StartedAtMs  int64                   `json:"startedAtMs,omitempty"`
	Handoff      *BriefingBargeInHandoff `json:"handoff,omitempty"`
}

// BriefingSessionView combines the podcast manifest with its playback state.
type BriefingSessionView struct {
	Manifest BriefingPodcastManifest `json:"manifest"`
	Playback BriefingPlaybackState   `json:"playback"`
}

// BriefingPlaybackCommand controls playback on POST /v1/voice-companion/briefings/{briefingId}/playback.
type BriefingPlaybackCommand struct {
	Action       string   `json:"action"`
	PositionMs   *int64   `json:"positionMs,omitempty"`
	ChapterIndex *int     `json:"chapterIndex,omitempty"`
	PlaybackRate *float64 `json:"playbackRate,omitempty"`
	Utterance    string   `json:"utterance,omitempty"`
	Resume       *bool    `json:"resume,omitempty"`
	RewindMs     *int64   `json:"rewindMs,omitempty"`
}

// BriefingPlaybackCommandResponse is returned by POST /v1/voice-companion/briefings/{briefingId}/playback.
type BriefingPlaybackCommandResponse struct {
	Playback BriefingPlaybackState   `json:"playback"`
	Handoff  *BriefingBargeInHandoff `json:"handoff,omitempty"`
}

// CompanionAudioTranscribeRequest matches POST /v1/voice-companion/audio/transcribe.
type CompanionAudioTranscribeRequest struct {
	AudioWAVBase64 string `json:"audio_wav_base64"`
	Language       string `json:"language,omitempty"`
	MimeType       string `json:"mime_type,omitempty"`
}

// CompanionAudioTranscribeResponse matches POST /v1/voice-companion/audio/transcribe response.
type CompanionAudioTranscribeResponse struct {
	Transcript string `json:"transcript"`
	DurationMs int64  `json:"duration_ms,omitempty"`
	Language   string `json:"language,omitempty"`
}

// BriefingBargeInRequest matches POST /v0/tenants/{tenantId}/voice-companion/barge-in.
type BriefingBargeInRequest struct {
	BriefingID    string `json:"briefing_id"`
	ChapterTitle  string `json:"chapter_title"`
	Utterance     string `json:"utterance"`
	TargetActorID string `json:"target_actor_id,omitempty"`
	IncludeAudio  bool   `json:"include_audio"`
}

// BriefingBargeInResponse matches POST /v0/tenants/{tenantId}/voice-companion/barge-in response.
type BriefingBargeInResponse struct {
	RoomID                  string `json:"room_id"`
	MessageID               string `json:"message_id"`
	RunID                   string `json:"run_id,omitempty"`
	AcknowledgementText     string `json:"acknowledgement_text"`
	AcknowledgementAudioB64 string `json:"acknowledgement_audio_base64,omitempty"`
	ContentType             string `json:"content_type,omitempty"`
}

// GetBriefingContext fetches server-aggregated daily commute briefing inputs for tenantID.
func (c *Client) GetBriefingContext(ctx context.Context, tenantID string) (BriefingContextResponse, error) {
	var out BriefingContextResponse
	if strings.TrimSpace(tenantID) == "" {
		return out, errors.New("api: tenantID is required")
	}
	path := fmt.Sprintf("/v0/tenants/%s/voice-companion/briefing-context", url.PathEscape(tenantID))
	err := c.DoJSON(ctx, http.MethodGet, path, nil, &out)
	return out, err
}

// GetLatestBriefing fetches the latest generated briefing session (or nil when none exists).
// Passing includeAudio=false omits embedded base64 audio payloads so chapters stream on demand.
func (c *Client) GetLatestBriefing(ctx context.Context, includeAudio bool) (*BriefingSessionView, error) {
	path := "/v1/voice-companion/briefings/latest?includeAudio=false"
	if includeAudio {
		path = "/v1/voice-companion/briefings/latest?includeAudio=true"
	}
	var env struct {
		Briefing *BriefingSessionView `json:"briefing"`
	}
	if err := c.DoJSON(ctx, http.MethodGet, path, nil, &env); err != nil {
		return nil, err
	}
	return env.Briefing, nil
}

// GenerateBriefing generates a new solo or duo commute briefing podcast.
func (c *Client) GenerateBriefing(ctx context.Context, req GenerateBriefingRequest) (BriefingSessionView, error) {
	if req.Input.AwayRecap == nil {
		req.Input.AwayRecap = []BriefingInputAwayRecapItem{}
	}
	if req.Input.CalendarEvents == nil {
		req.Input.CalendarEvents = []BriefingInputCalendarEvent{}
	}
	if req.Input.MeetingFollowUps == nil {
		req.Input.MeetingFollowUps = []BriefingInputMeetingFollowUp{}
	}
	if req.Input.PocketNotes == nil {
		req.Input.PocketNotes = []BriefingInputPocketNote{}
	}
	if req.Input.Highlights == nil {
		req.Input.Highlights = []BriefingInputHighlight{}
	}
	var out BriefingSessionView
	err := c.DoJSON(ctx, http.MethodPost, "/v1/voice-companion/briefings/generate", req, &out)
	return out, err
}

// GetBriefingChapterAudio downloads binary audio/wav bytes for one chapter of a generated briefing.
// When byteRange is non-empty (e.g., "bytes=0-65535"), an RFC 9110 Range header is attached.
// Response reads are capped at MaxBriefingChapterAudioBytes (24 MiB) to protect mobile memory.
func (c *Client) GetBriefingChapterAudio(ctx context.Context, briefingID string, chapterIndex int, byteRange string) ([]byte, string, error) {
	briefingID = strings.TrimSpace(briefingID)
	if briefingID == "" {
		return nil, "", errors.New("api: briefingID is required")
	}
	if chapterIndex < 0 {
		return nil, "", errors.New("api: chapterIndex must be non-negative")
	}
	path := fmt.Sprintf("/v1/voice-companion/briefings/%s/chapters/%d/audio", url.PathEscape(briefingID), chapterIndex)
	fullURL, err := c.resolveRequestURL(path)
	if err != nil {
		return nil, "", err
	}
	headers := map[string]string{
		"Accept": "audio/wav, */*",
	}
	if rng := strings.TrimSpace(byteRange); rng != "" {
		headers["Range"] = rng
	}
	req, err := c.buildRequest(ctx, http.MethodGet, fullURL, nil, headers)
	if err != nil {
		return nil, "", err
	}

	start := time.Now()
	resp, err := c.http.Do(req)
	rtt := time.Since(start)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()

	c.mu.Lock()
	c.recordRTTLocked(rtt)
	c.mu.Unlock()

	data, err := io.ReadAll(io.LimitReader(resp.Body, MaxBriefingChapterAudioBytes+1))
	if err != nil {
		return nil, "", fmt.Errorf("api: read chapter audio response: %w", err)
	}
	if int64(len(data)) > MaxBriefingChapterAudioBytes {
		return nil, "", fmt.Errorf("api: chapter audio exceeds maximum allowed size (%d bytes)", MaxBriefingChapterAudioBytes)
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return nil, "", parseAPIError(resp.StatusCode, data)
	}
	return data, resp.Header.Get("Content-Type"), nil
}

// ControlBriefingPlayback sends a playback command (play, pause, resume, chapter, rate, seek, barge_in, complete_handoff).
func (c *Client) ControlBriefingPlayback(ctx context.Context, briefingID string, cmd BriefingPlaybackCommand) (BriefingPlaybackCommandResponse, error) {
	var out BriefingPlaybackCommandResponse
	briefingID = strings.TrimSpace(briefingID)
	if briefingID == "" {
		return out, errors.New("api: briefingID is required")
	}
	path := fmt.Sprintf("/v1/voice-companion/briefings/%s/playback", url.PathEscape(briefingID))
	err := c.DoJSON(ctx, http.MethodPost, path, cmd, &out)
	return out, err
}

// TranscribeCompanionAudio sends a short WAV clip (base64) to local loopback ASR for transcription.
func (c *Client) TranscribeCompanionAudio(ctx context.Context, req CompanionAudioTranscribeRequest) (CompanionAudioTranscribeResponse, error) {
	if strings.TrimSpace(req.MimeType) == "" {
		req.MimeType = BriefingAudioFormatWAV
	}
	var out CompanionAudioTranscribeResponse
	err := c.DoJSON(ctx, http.MethodPost, "/v1/voice-companion/audio/transcribe", req, &out)
	return out, err
}

// SubmitBriefingBargeIn hands off a briefing interruption utterance to Another Me and returns
// the restrained verbal acknowledgement (plus optional WAV audio) and target chat receipt.
func (c *Client) SubmitBriefingBargeIn(ctx context.Context, tenantID string, req BriefingBargeInRequest) (BriefingBargeInResponse, error) {
	var out BriefingBargeInResponse
	if strings.TrimSpace(tenantID) == "" {
		return out, errors.New("api: tenantID is required")
	}
	path := fmt.Sprintf("/v0/tenants/%s/voice-companion/barge-in", url.PathEscape(tenantID))
	err := c.DoJSON(ctx, http.MethodPost, path, req, &out)
	return out, err
}

// IsHostUnreachableError reports whether err indicates the Desktop host is asleep,
// unreachable over LAN/Relay, or temporarily unavailable (502/503/504).
func IsHostUnreachableError(err error) bool {
	if err == nil {
		return false
	}
	if ce, ok := relaytransport.AsCloseError(err); ok {
		return ce.Code == relaytransport.CloseHostOffline || ce.Code == relaytransport.CloseHostSilent
	}
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		switch apiErr.StatusCode {
		case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return true
		}
		switch strings.ToUpper(strings.TrimSpace(apiErr.Code)) {
		case "SERVICE_UNAVAILABLE", "HOST_OFFLINE", "VOICE_COMPANION_UNAVAILABLE":
			return true
		}
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return true
	}
	var opErr *net.OpError
	if errors.As(err, &opErr) {
		return true
	}
	var dnsErr *net.DNSError
	return errors.As(err, &dnsErr)
}
