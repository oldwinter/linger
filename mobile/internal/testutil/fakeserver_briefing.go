package testutil

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// BriefingServerState tracks simulated #02 Bot FM Commute Briefing & Barge-In routes on FakeServer.
type BriefingServerState struct {
	Context               api.BriefingContextResponse
	Latest                *api.BriefingSessionView
	ChapterWAVByIndex     map[int][]byte
	FailChapterAudioCode  int
	FailContextStatus     int
	FailGenerateStatus    int
	FailTranscribeStatus  int
	FailBargeInStatus     int
	TranscribeResult      api.CompanionAudioTranscribeResponse
	AckText               string
	AckWAV                []byte
	BargeInRoomID         string
	NextBriefingSeq       int
	RecordedPlaybackCmds  []api.BriefingPlaybackCommand
	RecordedBargeInReqs   []api.BriefingBargeInRequest
	RecordedTranscribeReq []api.CompanionAudioTranscribeRequest
	LastLatestQuery       string
	LastChapterRange      string
}

func makeTestToneWAV(sampleRate int, durationMs int, freqHz float64) []byte {
	if sampleRate <= 0 {
		sampleRate = 16000
	}
	if durationMs <= 0 {
		durationMs = 120
	}
	numSamples := sampleRate * durationMs / 1000
	if numSamples < 16 {
		numSamples = 16
	}
	dataSize := uint32(numSamples * 2)
	riffSize := uint32(36) + dataSize
	byteRate := uint32(sampleRate * 2)

	var buf bytes.Buffer
	buf.Grow(44 + int(dataSize))
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, riffSize)
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, byteRate)
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, dataSize)

	var sb [2]byte
	for i := 0; i < numSamples; i++ {
		s := 0.25 * math.Sin(2*math.Pi*freqHz*float64(i)/float64(sampleRate))
		v := int16(math.Round(s * 32767.0))
		binary.LittleEndian.PutUint16(sb[:], uint16(v))
		buf.Write(sb[:])
	}
	return buf.Bytes()
}

func defaultBriefingState() *BriefingServerState {
	ch0WAV := makeTestToneWAV(8000, 10000, 440)
	ch1WAV := makeTestToneWAV(8000, 10000, 523.25)
	ackWAV := makeTestToneWAV(8000, 120, 660)

	return &BriefingServerState{
		Context: api.BriefingContextResponse{
			DateLabel:    "Friday, Dec 5",
			ListenerName: "Alex",
			AwayRecap: []api.BriefingAwayRecapItem{
				{
					RoomName:      "Product Launch",
					Summary:       "Release checklist is ready for final sign-off.",
					UnreadCount:   2,
					HighlightedBy: "Scout",
				},
			},
			CalendarEvents: []api.BriefingCalendarEvent{
				{
					Title:     "Mobile Release Sync",
					StartTime: "10:00",
					EndTime:   "10:30",
					Location:  "Studio Room A",
					Attendees: []string{"Alex", "Maya"},
				},
			},
			MeetingFollowUps: []api.BriefingMeetingFollowUp{
				{
					MeetingTitle: "Architecture Review",
					Action:       "Confirm mobile chapter streaming budget.",
					Owner:        "Alex",
					DueAt:        "Today 17:00",
					Status:       "open",
				},
			},
			PocketNotes: []api.BriefingPocketNote{
				{
					ID:        "note_1",
					Title:     "Commute idea",
					Content:   "Check Bot FM handoff resume rewind.",
					CreatedAt: "2026-12-05T08:15:00Z",
				},
			},
			Highlights: []api.BriefingHighlight{
				{
					Source:     "Release Ops",
					Summary:    "All CI checks passed on main.",
					Importance: "high",
				},
			},
			Counts: api.BriefingContextCounts{
				AwayRecap:        1,
				CalendarEvents:   1,
				MeetingFollowUps: 1,
				PocketNotes:      1,
				Highlights:       1,
			},
		},
		ChapterWAVByIndex: map[int][]byte{
			0: ch0WAV,
			1: ch1WAV,
		},
		TranscribeResult: api.CompanionAudioTranscribeResponse{
			Transcript: "Ask Scout to check the release checklist before 10.",
			DurationMs: 1400,
			Language:   "en",
		},
		AckText:       "Noted. Handed off to Another Me in Product Launch.",
		AckWAV:        ackWAV,
		BargeInRoomID: "room_general",
	}
}

func (f *FakeServer) ensureBriefingStateLocked() *BriefingServerState {
	if f.briefingState == nil {
		f.briefingState = defaultBriefingState()
	}
	return f.briefingState
}

// ConfigureBriefing mutates FakeServer's #02 Commute Briefing & Barge-In test state safely.
func (f *FakeServer) ConfigureBriefing(fn func(st *BriefingServerState)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.ensureBriefingStateLocked()
	fn(st)
}

// SeedBriefingSession installs a ready two-chapter duo briefing session on FakeServer.
func (f *FakeServer) SeedBriefingSession(style string, scriptOnly bool) api.BriefingSessionView {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.ensureBriefingStateLocked()
	sess := st.buildSessionLocked(style, scriptOnly)
	st.Latest = &sess
	return cloneBriefingSession(sess, true)
}

// SnapshotBriefingPlaybackCommands returns recorded POST /playback commands.
func (f *FakeServer) SnapshotBriefingPlaybackCommands() []api.BriefingPlaybackCommand {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.briefingState == nil {
		return nil
	}
	return append([]api.BriefingPlaybackCommand(nil), f.briefingState.RecordedPlaybackCmds...)
}

// SnapshotBriefingBargeInRequests returns recorded POST /barge-in requests.
func (f *FakeServer) SnapshotBriefingBargeInRequests() []api.BriefingBargeInRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.briefingState == nil {
		return nil
	}
	return append([]api.BriefingBargeInRequest(nil), f.briefingState.RecordedBargeInReqs...)
}

func (st *BriefingServerState) buildSessionLocked(style string, scriptOnly bool) api.BriefingSessionView {
	if style != api.BriefingStyleSolo {
		style = api.BriefingStyleDuo
	}
	st.NextBriefingSeq++
	id := fmt.Sprintf("brief_test_%d", st.NextBriefingSeq)
	audioFormat := api.BriefingAudioFormatWAV
	if scriptOnly {
		audioFormat = api.BriefingAudioFormatScriptOnly
	}
	ch0WAV := st.ChapterWAVByIndex[0]
	ch1WAV := st.ChapterWAVByIndex[1]
	if len(ch0WAV) == 0 {
		ch0WAV = makeTestToneWAV(8000, 10000, 440)
		st.ChapterWAVByIndex[0] = ch0WAV
	}
	if len(ch1WAV) == 0 {
		ch1WAV = makeTestToneWAV(8000, 10000, 523.25)
		st.ChapterWAVByIndex[1] = ch1WAV
	}

	coRole := "co_host"
	coSpeaker := "Maya"
	if style == api.BriefingStyleSolo {
		coRole = "podcast_host"
		coSpeaker = "Alex Host"
	}

	ch0 := api.BriefingChapterManifest{
		ChapterID:   "ch_1",
		Index:       0,
		Title:       "Opening & While You Were Away",
		Speaker:     "Alex Host",
		SpeakerRole: "podcast_host",
		Text:        "Good morning Alex. In Product Launch, Scout flagged that the release checklist is ready.",
		StartMs:     0,
		EndMs:       10000,
		DurationMs:  10000,
	}
	ch1 := api.BriefingChapterManifest{
		ChapterID:   "ch_2",
		Index:       1,
		Title:       "Today's Schedule & Follow-Ups",
		Speaker:     coSpeaker,
		SpeakerRole: coRole,
		Text:        "At 10:00 you have Mobile Release Sync, plus one open architecture follow-up due today.",
		StartMs:     10000,
		EndMs:       20000,
		DurationMs:  10000,
	}
	if !scriptOnly {
		ch0.AudioBase64 = base64.StdEncoding.EncodeToString(ch0WAV)
		ch0.ContentType = api.BriefingAudioFormatWAV
		ch0.SampleRateHz = 8000
		ch1.AudioBase64 = base64.StdEncoding.EncodeToString(ch1WAV)
		ch1.ContentType = api.BriefingAudioFormatWAV
		ch1.SampleRateHz = 8000
	}

	dateLabel := strings.TrimSpace(st.Context.DateLabel)
	if dateLabel == "" {
		dateLabel = "Today"
	}
	return api.BriefingSessionView{
		Manifest: api.BriefingPodcastManifest{
			ID:                id,
			Title:             dateLabel + " Commute Briefing",
			Style:             style,
			GeneratedBy:       "deterministic_fallback",
			CreatedAt:         time.Date(2026, 12, 5, 8, 30, 0, 0, time.UTC).Format(time.RFC3339),
			TotalDurationMs:   20000,
			TargetDurationSec: 240,
			AudioFormat:       audioFormat,
			Chapters:          []api.BriefingChapterManifest{ch0, ch1},
		},
		Playback: api.BriefingPlaybackState{
			Kind:         api.BriefingPlaybackIdle,
			PositionMs:   0,
			ChapterIndex: 0,
			PlaybackRate: 1.0,
		},
	}
}

func cloneBriefingSession(in api.BriefingSessionView, includeAudio bool) api.BriefingSessionView {
	out := in
	chapters := make([]api.BriefingChapterManifest, len(in.Manifest.Chapters))
	for i, ch := range in.Manifest.Chapters {
		cp := ch
		if !includeAudio {
			cp.AudioBase64 = ""
		}
		chapters[i] = cp
	}
	out.Manifest.Chapters = chapters
	return out
}

func (f *FakeServer) serveBriefingRoute(w http.ResponseWriter, r *http.Request) bool {
	path := r.URL.Path

	// 1. GET /v0/tenants/{tenantId}/voice-companion/briefing-context
	if r.Method == http.MethodGet &&
		strings.HasPrefix(path, "/v0/tenants/") &&
		strings.HasSuffix(path, "/voice-companion/briefing-context") {
		f.mu.Lock()
		st := f.ensureBriefingStateLocked()
		failStatus := st.FailContextStatus
		ctxResp := st.Context
		f.mu.Unlock()
		if failStatus != 0 {
			writeJSONError(w, failStatus, "SERVICE_UNAVAILABLE", "briefing context unavailable")
			return true
		}
		writeJSON(w, http.StatusOK, ctxResp)
		return true
	}

	// 2. POST /v0/tenants/{tenantId}/voice-companion/barge-in
	if r.Method == http.MethodPost &&
		strings.HasPrefix(path, "/v0/tenants/") &&
		strings.HasSuffix(path, "/voice-companion/barge-in") {
		var req api.BriefingBargeInRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Utterance) == "" {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "utterance is required")
			return true
		}
		f.mu.Lock()
		st := f.ensureBriefingStateLocked()
		failStatus := st.FailBargeInStatus
		st.RecordedBargeInReqs = append(st.RecordedBargeInReqs, req)
		roomID := st.BargeInRoomID
		if roomID == "" {
			roomID = "room_general"
		}
		ackText := st.AckText
		ackWAV := append([]byte(nil), st.AckWAV...)
		seq := len(st.RecordedBargeInReqs)
		f.mu.Unlock()
		if failStatus != 0 {
			writeJSONError(w, failStatus, "SERVICE_UNAVAILABLE", "barge-in unavailable")
			return true
		}
		resp := api.BriefingBargeInResponse{
			RoomID:              roomID,
			MessageID:           fmt.Sprintf("msg_barge_%d", seq),
			RunID:               fmt.Sprintf("run_barge_%d", seq),
			AcknowledgementText: ackText,
		}
		if req.IncludeAudio && len(ackWAV) > 0 {
			resp.AcknowledgementAudioB64 = base64.StdEncoding.EncodeToString(ackWAV)
			resp.ContentType = api.BriefingAudioFormatWAV
		}
		writeJSON(w, http.StatusOK, resp)
		return true
	}

	// 3. GET /v1/voice-companion/briefings/latest
	if r.Method == http.MethodGet && path == "/v1/voice-companion/briefings/latest" {
		includeAudio := true
		if strings.EqualFold(r.URL.Query().Get("includeAudio"), "false") {
			includeAudio = false
		}
		f.mu.Lock()
		st := f.ensureBriefingStateLocked()
		st.LastLatestQuery = r.URL.RawQuery
		var out *api.BriefingSessionView
		if st.Latest != nil {
			cp := cloneBriefingSession(*st.Latest, includeAudio)
			out = &cp
		}
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"briefing": out})
		return true
	}

	// 4. POST /v1/voice-companion/briefings/generate
	if r.Method == http.MethodPost && path == "/v1/voice-companion/briefings/generate" {
		var req api.GenerateBriefingRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid generate briefing body")
			return true
		}
		f.mu.Lock()
		st := f.ensureBriefingStateLocked()
		failStatus := st.FailGenerateStatus
		if failStatus != 0 {
			f.mu.Unlock()
			writeJSONError(w, failStatus, "SERVICE_UNAVAILABLE", "briefing generator unavailable")
			return true
		}
		scriptOnly := req.SynthesizeAudio != nil && !*req.SynthesizeAudio
		sess := st.buildSessionLocked(req.Style, scriptOnly)
		st.Latest = &sess
		out := cloneBriefingSession(sess, true)
		f.mu.Unlock()
		writeJSON(w, http.StatusCreated, out)
		return true
	}

	// 5. POST /v1/voice-companion/audio/transcribe
	if r.Method == http.MethodPost && path == "/v1/voice-companion/audio/transcribe" {
		var req api.CompanionAudioTranscribeRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(strings.TrimSpace(req.AudioWAVBase64)) < 44 {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "audio_wav_base64 is required")
			return true
		}
		f.mu.Lock()
		st := f.ensureBriefingStateLocked()
		st.RecordedTranscribeReq = append(st.RecordedTranscribeReq, req)
		failStatus := st.FailTranscribeStatus
		res := st.TranscribeResult
		f.mu.Unlock()
		if failStatus != 0 {
			writeJSONError(w, failStatus, "SERVICE_UNAVAILABLE", "local ASR unavailable")
			return true
		}
		writeJSON(w, http.StatusOK, res)
		return true
	}

	if !strings.HasPrefix(path, "/v1/voice-companion/briefings/") {
		return false
	}
	rest := strings.TrimPrefix(path, "/v1/voice-companion/briefings/")
	parts := strings.Split(rest, "/")

	// 6. GET /v1/voice-companion/briefings/{briefingId}/chapters/{chapterIndex}/audio
	if r.Method == http.MethodGet && len(parts) == 4 && parts[1] == "chapters" && parts[3] == "audio" {
		chIdx, err := strconv.Atoi(parts[2])
		if err != nil || chIdx < 0 {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid chapter index")
			return true
		}
		f.mu.Lock()
		st := f.ensureBriefingStateLocked()
		st.LastChapterRange = r.Header.Get("Range")
		failStatus := st.FailChapterAudioCode
		raw := append([]byte(nil), st.ChapterWAVByIndex[chIdx]...)
		f.mu.Unlock()
		if failStatus != 0 {
			writeJSONError(w, failStatus, "NOT_AVAILABLE", "chapter audio stream disabled")
			return true
		}
		if len(raw) == 0 {
			writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "chapter audio not found")
			return true
		}
		serveBinaryRangeWAV(w, r, raw)
		return true
	}

	// 7. POST /v1/voice-companion/briefings/{briefingId}/playback
	if r.Method == http.MethodPost && len(parts) == 2 && parts[1] == "playback" {
		var cmd api.BriefingPlaybackCommand
		if err := json.NewDecoder(r.Body).Decode(&cmd); err != nil || strings.TrimSpace(cmd.Action) == "" {
			writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "action is required")
			return true
		}
		f.mu.Lock()
		st := f.ensureBriefingStateLocked()
		st.RecordedPlaybackCmds = append(st.RecordedPlaybackCmds, cmd)
		var pb api.BriefingPlaybackState
		if st.Latest != nil {
			pb = st.Latest.Playback
		} else {
			pb = api.BriefingPlaybackState{Kind: api.BriefingPlaybackIdle, PlaybackRate: 1.0}
		}
		switch cmd.Action {
		case "play", "resume":
			pb.Kind = api.BriefingPlaybackPlaying
		case "pause":
			pb.Kind = api.BriefingPlaybackPaused
			pb.Reason = "user_pause"
		case "chapter":
			if cmd.ChapterIndex != nil {
				pb.ChapterIndex = *cmd.ChapterIndex
			}
		case "seek":
			if cmd.PositionMs != nil {
				pb.PositionMs = *cmd.PositionMs
			}
		case "rate":
			if cmd.PlaybackRate != nil {
				pb.PlaybackRate = *cmd.PlaybackRate
			}
		case "barge_in":
			pb.Kind = api.BriefingPlaybackHandedOff
		case "complete_handoff":
			if cmd.RewindMs != nil {
				pb.PositionMs -= *cmd.RewindMs
				if pb.PositionMs < 0 {
					pb.PositionMs = 0
				}
			}
			if cmd.Resume != nil && *cmd.Resume {
				pb.Kind = api.BriefingPlaybackPlaying
			} else {
				pb.Kind = api.BriefingPlaybackPaused
			}
		}
		if st.Latest != nil {
			st.Latest.Playback = pb
		}
		f.mu.Unlock()
		writeJSON(w, http.StatusOK, api.BriefingPlaybackCommandResponse{Playback: pb})
		return true
	}

	return false
}

func serveBinaryRangeWAV(w http.ResponseWriter, r *http.Request, raw []byte) {
	total := len(raw)
	w.Header().Set("Content-Type", api.BriefingAudioFormatWAV)
	w.Header().Set("Accept-Ranges", "bytes")

	rng := strings.TrimSpace(r.Header.Get("Range"))
	if rng == "" {
		w.Header().Set("Content-Length", strconv.Itoa(total))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(raw)
		return
	}
	if !strings.HasPrefix(rng, "bytes=") {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", total))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return
	}
	spec := strings.TrimPrefix(rng, "bytes=")
	dash := strings.IndexByte(spec, '-')
	if dash < 0 {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", total))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return
	}
	startStr := strings.TrimSpace(spec[:dash])
	endStr := strings.TrimSpace(spec[dash+1:])
	start, err := strconv.Atoi(startStr)
	if err != nil || start < 0 || start >= total {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", total))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return
	}
	end := total - 1
	if endStr != "" {
		parsedEnd, endErr := strconv.Atoi(endStr)
		if endErr != nil || parsedEnd < start {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", total))
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		if parsedEnd < end {
			end = parsedEnd
		}
	}
	slice := raw[start : end+1]
	w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, total))
	w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
	w.WriteHeader(http.StatusPartialContent)
	_, _ = w.Write(slice)
}
