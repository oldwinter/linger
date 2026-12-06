package voice

import (
	"context"
	"encoding/base64"
	"errors"
	"math"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// BriefingPlayerStatus describes the playback and Voice Barge-In lifecycle state.
type BriefingPlayerStatus string

const (
	BriefingStatusIdle              BriefingPlayerStatus = "idle"
	BriefingStatusLoading           BriefingPlayerStatus = "loading"
	BriefingStatusPlaying           BriefingPlayerStatus = "playing"
	BriefingStatusPaused            BriefingPlayerStatus = "paused"
	BriefingStatusRecordingBargeIn  BriefingPlayerStatus = "recording_barge_in"
	BriefingStatusSubmittingBargeIn BriefingPlayerStatus = "submitting_barge_in"
	BriefingStatusHandedOff         BriefingPlayerStatus = "handed_off"
	BriefingStatusCompleted         BriefingPlayerStatus = "completed"
)

const (
	// BargeInRewindMs is the local rewind offset applied when resuming after a barge-in handoff.
	BargeInRewindMs int64 = 2000

	defaultBriefingChunkInterval = 20 * time.Millisecond
	defaultMaxBargeInDuration    = 60 * time.Second
	defaultBriefingDurationSec   = 240
	briefingProgressNotifyStep   = 150 * time.Millisecond

	defaultMaxAudioCacheBytes   = 16 << 20 // 16 MiB bounded LRU cache for decoded chapter PCM
	defaultMaxAudioCacheEntries = 2        // keep at most current + 1 adjacent chapter decoded
	maxInlineChapterAudioBytes  = 24 << 20 // reject oversized base64 payloads before decoding
)

var (
	// BriefingPlaybackRates lists supported playback speed steps.
	BriefingPlaybackRates = []float64{0.75, 1.0, 1.25, 1.5, 2.0}

	// ErrBriefingNoManifest indicates playback was requested before any briefing was loaded.
	ErrBriefingNoManifest = errors.New("voice: no briefing loaded")
	// ErrBriefingHostOffline indicates the desktop host is asleep or unreachable.
	ErrBriefingHostOffline = errors.New("voice: desktop host unreachable")
	// ErrEmptyBargeInRecording indicates no microphone samples were captured before commit.
	ErrEmptyBargeInRecording = errors.New("voice: empty barge-in audio recording")
	// ErrEmptyBargeInTranscript indicates local ASR returned an empty transcript.
	ErrEmptyBargeInTranscript = errors.New("voice: empty barge-in transcript")
	// ErrBriefingBusy indicates a duplicate briefing generation, capture, or barge-in is already in flight.
	ErrBriefingBusy = errors.New("voice: briefing operation already in progress")
)

// NextBriefingPlaybackRate cycles 1.0x -> 1.25x -> 1.5x -> 2.0x -> 0.75x -> 1.0x.
func NextBriefingPlaybackRate(current float64) float64 {
	order := []float64{1.0, 1.25, 1.5, 2.0, 0.75}
	for i, r := range order {
		if math.Abs(current-r) < 0.05 {
			return order[(i+1)%len(order)]
		}
	}
	return 1.25
}

func clampBriefingPlaybackRate(rate float64) float64 {
	if math.IsNaN(rate) || math.IsInf(rate, 0) || rate <= 0 {
		return 1.0
	}
	if rate < 0.75 {
		return 0.75
	}
	if rate > 2.0 {
		return 2.0
	}
	return rate
}

// BargeInReceipt captures the Another Me handoff confirmation returned by POST barge-in.
type BargeInReceipt struct {
	RoomID              string
	MessageID           string
	RunID               string
	AcknowledgementText string
	Utterance           string
	ChapterTitle        string
	CreatedAt           time.Time
}

// BriefingSnapshot is an immutable UI-safe copy of the Commute Briefing Player state.
type BriefingSnapshot struct {
	Status              BriefingPlayerStatus
	Context             *api.BriefingContextResponse
	ContextLoading      bool
	Generating          bool
	Manifest            *api.BriefingPodcastManifest
	ChapterIndex        int
	PositionMs          int64
	ChapterPositionMs   int64
	PlaybackRate        float64
	AudioUnlocked       bool
	AudioUnlockNeeded   bool
	AudioAvailable      bool
	RecordingLevel      float32
	RecordingDurationMs int64
	HandoffActive       bool
	Receipt             *BargeInReceipt
	HostOffline         bool
	ErrorCode           string
	ErrorMessage        string
	LastUtterance       string
	SuspendedPaused     bool
	AckAudioPlayed      int
}

// CurrentChapter returns the active chapter manifest, if any.
func (s BriefingSnapshot) CurrentChapter() (api.BriefingChapterManifest, bool) {
	if s.Manifest == nil || len(s.Manifest.Chapters) == 0 {
		return api.BriefingChapterManifest{}, false
	}
	idx := s.ChapterIndex
	if idx < 0 {
		idx = 0
	}
	if idx >= len(s.Manifest.Chapters) {
		idx = len(s.Manifest.Chapters) - 1
	}
	return s.Manifest.Chapters[idx], true
}

// BriefingPlayerDeps configures API access, OS audio/permissions, and callbacks.
type BriefingPlayerDeps struct {
	Client             func() *api.Client
	TenantID           func() string
	Audio              AudioDevice
	Permissions        MicPermissionProvider
	OnChange           func()
	ChunkInterval      time.Duration
	MaxBargeInDuration time.Duration
	MaxAudioCacheBytes int
}

// BriefingPlayer drives Bot FM Commute Briefing WAV playback and Voice Barge-In handoff.
// All exported methods are safe to call concurrently from UI and background goroutines.
type BriefingPlayer struct {
	deps BriefingPlayerDeps

	mu     sync.Mutex
	closed bool
	snap   BriefingSnapshot

	// Per-chapter decoded WAV cache for the active briefing ID (bounded LRU).
	audioCacheID    string
	audioCache      map[int]*WAVAudio
	audioCacheLRU   map[int]uint64
	audioCacheBytes int
	audioCacheTick  uint64

	// Active chapter playback loop state.
	playGen    uint64
	playCancel context.CancelFunc
	playback   AudioPlayback
	playWG     sync.WaitGroup

	// Active acknowledgement WAV playback state.
	ackGen    uint64
	ackCancel context.CancelFunc
	ackPlay   AudioPlayback
	ackWG     sync.WaitGroup

	// Active Voice Barge-In microphone capture & submission state.
	recStarting   bool
	recGen        uint64
	recCancel     context.CancelFunc
	recCapture    AudioCapture
	recSamples    []float32
	recSampleRate int
	recDone       chan struct{}
	recWG         sync.WaitGroup
	bargeInGen    uint64
	bargeInCancel context.CancelFunc

	// Lifecycle context for fire-and-forget playback state syncs.
	baseCtx    context.Context
	baseCancel context.CancelFunc
	syncWG     sync.WaitGroup
}

// NewBriefingPlayer constructs a Commute Briefing player with native audio defaults.
func NewBriefingPlayer(deps BriefingPlayerDeps) *BriefingPlayer {
	if deps.Audio == nil {
		deps.Audio = DefaultAudioDevice()
	}
	if deps.Permissions == nil {
		deps.Permissions = SystemMicPermission{}
	}
	if deps.ChunkInterval <= 0 {
		deps.ChunkInterval = defaultBriefingChunkInterval
	}
	if deps.MaxBargeInDuration <= 0 {
		deps.MaxBargeInDuration = defaultMaxBargeInDuration
	}
	if deps.MaxAudioCacheBytes <= 0 {
		deps.MaxAudioCacheBytes = defaultMaxAudioCacheBytes
	}
	baseCtx, baseCancel := context.WithCancel(context.Background())
	return &BriefingPlayer{
		deps:          deps,
		audioCache:    map[int]*WAVAudio{},
		audioCacheLRU: map[int]uint64{},
		baseCtx:       baseCtx,
		baseCancel:    baseCancel,
		snap: BriefingSnapshot{
			Status:       BriefingStatusIdle,
			PlaybackRate: 1.0,
		},
	}
}

// AudioCacheStats returns the current decoded chapter cache entry count and approximate PCM byte footprint.
func (p *BriefingPlayer) AudioCacheStats() (entries int, bytes int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.audioCache), p.audioCacheBytes
}

func wavMemoryBytes(w *WAVAudio) int {
	if w == nil {
		return 0
	}
	return len(w.Samples) * 4
}

func (p *BriefingPlayer) resetAudioCacheLocked(briefingID string) {
	p.audioCacheID = briefingID
	p.audioCache = map[int]*WAVAudio{}
	p.audioCacheLRU = map[int]uint64{}
	p.audioCacheBytes = 0
}

func (p *BriefingPlayer) evictAudioCacheLocked(keepIdx int) {
	budget := p.deps.MaxAudioCacheBytes
	if budget <= 0 {
		budget = defaultMaxAudioCacheBytes
	}
	for (p.audioCacheBytes > budget || len(p.audioCache) > defaultMaxAudioCacheEntries) && len(p.audioCache) > 0 {
		victim := -1
		var oldestTick uint64
		// First pass: prefer evicting chapters other than keepIdx and the active playing chapter.
		for idx := range p.audioCache {
			if idx == keepIdx || idx == p.snap.ChapterIndex {
				continue
			}
			t := p.audioCacheLRU[idx]
			if victim == -1 || t < oldestTick {
				victim = idx
				oldestTick = t
			}
		}
		// Second pass: if budget is still exceeded, evict any chapter other than keepIdx.
		if victim == -1 {
			for idx := range p.audioCache {
				if idx == keepIdx {
					continue
				}
				t := p.audioCacheLRU[idx]
				if victim == -1 || t < oldestTick {
					victim = idx
					oldestTick = t
				}
			}
		}
		// Final fallback: evict keepIdx itself if a single chapter alone exceeds the byte budget.
		if victim == -1 {
			if p.audioCacheBytes > budget {
				victim = keepIdx
			} else {
				break
			}
		}
		if w, ok := p.audioCache[victim]; ok {
			p.audioCacheBytes -= wavMemoryBytes(w)
			if p.audioCacheBytes < 0 {
				p.audioCacheBytes = 0
			}
			delete(p.audioCache, victim)
			delete(p.audioCacheLRU, victim)
		} else {
			break
		}
	}
}

// HasActiveSession reports without copying the snapshot whether a briefing manifest is
// currently active (loading, playing, paused, recording, submitting, or handed off).
func (p *BriefingPlayer) HasActiveSession() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.snap.Manifest == nil {
		return false
	}
	switch p.snap.Status {
	case BriefingStatusLoading,
		BriefingStatusPlaying,
		BriefingStatusPaused,
		BriefingStatusRecordingBargeIn,
		BriefingStatusSubmittingBargeIn,
		BriefingStatusHandedOff:
		return true
	default:
		return false
	}
}

// Snapshot returns a thread-safe deep copy of the player state.
func (p *BriefingPlayer) Snapshot() BriefingSnapshot {
	p.mu.Lock()
	defer p.mu.Unlock()
	cp := p.snap
	if p.snap.Context != nil {
		ctxCopy := *p.snap.Context
		if len(p.snap.Context.AwayRecap) > 0 {
			ctxCopy.AwayRecap = append([]api.BriefingAwayRecapItem(nil), p.snap.Context.AwayRecap...)
		}
		if len(p.snap.Context.CalendarEvents) > 0 {
			ctxCopy.CalendarEvents = append([]api.BriefingCalendarEvent(nil), p.snap.Context.CalendarEvents...)
		}
		if len(p.snap.Context.MeetingFollowUps) > 0 {
			ctxCopy.MeetingFollowUps = append([]api.BriefingMeetingFollowUp(nil), p.snap.Context.MeetingFollowUps...)
		}
		if len(p.snap.Context.PocketNotes) > 0 {
			ctxCopy.PocketNotes = append([]api.BriefingPocketNote(nil), p.snap.Context.PocketNotes...)
		}
		if len(p.snap.Context.Highlights) > 0 {
			ctxCopy.Highlights = append([]api.BriefingHighlight(nil), p.snap.Context.Highlights...)
		}
		cp.Context = &ctxCopy
	}
	if p.snap.Manifest != nil {
		manCopy := *p.snap.Manifest
		if len(p.snap.Manifest.Chapters) > 0 {
			manCopy.Chapters = append([]api.BriefingChapterManifest(nil), p.snap.Manifest.Chapters...)
		}
		cp.Manifest = &manCopy
	}
	if p.snap.Receipt != nil {
		recCopy := *p.snap.Receipt
		cp.Receipt = &recCopy
	}
	return cp
}

func (p *BriefingPlayer) notify() {
	if p.deps.OnChange != nil {
		p.deps.OnChange()
	}
}

func (p *BriefingPlayer) client() *api.Client {
	if p.deps.Client == nil {
		return nil
	}
	return p.deps.Client()
}

func (p *BriefingPlayer) tenantID() string {
	if p.deps.TenantID == nil {
		return ""
	}
	return strings.TrimSpace(p.deps.TenantID())
}

// Refresh loads both today's aggregated briefing context and the latest briefing metadata.
func (p *BriefingPlayer) Refresh(ctx context.Context) error {
	cl := p.client()
	tid := p.tenantID()
	if cl == nil || tid == "" {
		p.mu.Lock()
		p.snap.HostOffline = true
		p.snap.ContextLoading = false
		p.mu.Unlock()
		p.notify()
		return ErrBriefingHostOffline
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return context.Canceled
	}
	if p.snap.ContextLoading {
		p.mu.Unlock()
		return nil
	}
	p.snap.ContextLoading = true
	p.snap.HostOffline = false
	p.snap.ErrorCode = ""
	p.snap.ErrorMessage = ""
	p.mu.Unlock()
	p.notify()

	var (
		ctxResp api.BriefingContextResponse
		ctxErr  error
		latest  *api.BriefingSessionView
		latErr  error
		fetchWG sync.WaitGroup
	)
	fetchWG.Add(2)
	go func() {
		defer fetchWG.Done()
		ctxResp, ctxErr = cl.GetBriefingContext(ctx, tid)
	}()
	go func() {
		defer fetchWG.Done()
		latest, latErr = cl.GetLatestBriefing(ctx, false)
	}()
	fetchWG.Wait()

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return context.Canceled
	}
	p.snap.ContextLoading = false
	if ctxErr == nil {
		cCopy := ctxResp
		p.snap.Context = &cCopy
	}
	if latErr == nil && latest != nil {
		p.applySessionLocked(latest, false)
	}
	firstErr := ctxErr
	if firstErr == nil && latErr != nil && !isNotFoundAPIError(latErr) {
		firstErr = latErr
	}
	if firstErr != nil {
		p.recordErrorLocked(firstErr)
	}
	p.mu.Unlock()
	p.notify()
	return firstErr
}

// LoadContext fetches only GET /v0/tenants/{tenantId}/voice-companion/briefing-context.
func (p *BriefingPlayer) LoadContext(ctx context.Context) (api.BriefingContextResponse, error) {
	cl := p.client()
	tid := p.tenantID()
	if cl == nil || tid == "" {
		p.mu.Lock()
		p.snap.HostOffline = true
		p.mu.Unlock()
		p.notify()
		return api.BriefingContextResponse{}, ErrBriefingHostOffline
	}
	p.mu.Lock()
	p.snap.ContextLoading = true
	p.snap.HostOffline = false
	p.snap.ErrorCode = ""
	p.snap.ErrorMessage = ""
	p.mu.Unlock()
	p.notify()

	resp, err := cl.GetBriefingContext(ctx, tid)
	p.mu.Lock()
	p.snap.ContextLoading = false
	if err != nil {
		p.recordErrorLocked(err)
	} else {
		cCopy := resp
		p.snap.Context = &cCopy
	}
	p.mu.Unlock()
	p.notify()
	return resp, err
}

// LoadLatest fetches GET /v1/voice-companion/briefings/latest?includeAudio=false and updates local state.
func (p *BriefingPlayer) LoadLatest(ctx context.Context) (*api.BriefingSessionView, error) {
	cl := p.client()
	if cl == nil {
		p.mu.Lock()
		p.snap.HostOffline = true
		p.mu.Unlock()
		p.notify()
		return nil, ErrBriefingHostOffline
	}
	session, err := cl.GetLatestBriefing(ctx, false)
	p.mu.Lock()
	if err != nil {
		if !isNotFoundAPIError(err) {
			p.recordErrorLocked(err)
		}
	} else if session != nil {
		p.applySessionLocked(session, false)
	}
	p.mu.Unlock()
	p.notify()
	return session, err
}

// SetSession installs an already-loaded briefing session (useful for restored state or tests).
func (p *BriefingPlayer) SetSession(session *api.BriefingSessionView) {
	cleanupPlay, cleanupAck, cleanupRec := p.stopAllActiveHandles()
	cleanupPlay()
	cleanupAck()
	cleanupRec()

	p.mu.Lock()
	if session != nil {
		p.applySessionLocked(session, true)
	} else {
		p.resetAudioCacheLocked("")
		p.snap.Manifest = nil
		p.snap.Status = BriefingStatusIdle
		p.snap.ChapterIndex = 0
		p.snap.PositionMs = 0
		p.snap.ChapterPositionMs = 0
		p.snap.AudioAvailable = false
		p.snap.Receipt = nil
		p.snap.HandoffActive = false
	}
	p.mu.Unlock()
	p.notify()
}

// Generate builds a fresh solo or duo commute briefing from aggregated real tenant inputs.
func (p *BriefingPlayer) Generate(ctx context.Context, style string) (api.BriefingSessionView, error) {
	if style != api.BriefingStyleSolo {
		style = api.BriefingStyleDuo
	}
	cl := p.client()
	tid := p.tenantID()
	if cl == nil || tid == "" {
		p.mu.Lock()
		p.snap.HostOffline = true
		p.mu.Unlock()
		p.notify()
		return api.BriefingSessionView{}, ErrBriefingHostOffline
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return api.BriefingSessionView{}, context.Canceled
	}
	if p.snap.Generating {
		p.mu.Unlock()
		return api.BriefingSessionView{}, ErrBriefingBusy
	}
	p.snap.Generating = true
	p.snap.HostOffline = false
	p.snap.ErrorCode = ""
	p.snap.ErrorMessage = ""
	existingCtx := p.snap.Context
	p.mu.Unlock()

	cleanupPlay, cleanupAck, cleanupRec := p.stopAllActiveHandles()
	cleanupPlay()
	cleanupAck()
	cleanupRec()
	p.notify()

	var ctxData api.BriefingContextResponse
	if existingCtx != nil {
		ctxData = *existingCtx
	} else {
		fetched, err := cl.GetBriefingContext(ctx, tid)
		if err != nil {
			p.mu.Lock()
			p.snap.Generating = false
			p.recordErrorLocked(err)
			p.mu.Unlock()
			p.notify()
			return api.BriefingSessionView{}, err
		}
		ctxData = fetched
		p.mu.Lock()
		cCopy := fetched
		p.snap.Context = &cCopy
		p.mu.Unlock()
	}

	synth := true
	session, err := cl.GenerateBriefing(ctx, api.GenerateBriefingRequest{
		Style:             style,
		TargetDurationSec: defaultBriefingDurationSec,
		SynthesizeAudio:   &synth,
		Input:             ctxData.ToBriefingInput(),
	})
	if err != nil {
		p.mu.Lock()
		p.snap.Generating = false
		p.recordErrorLocked(err)
		p.mu.Unlock()
		p.notify()
		return api.BriefingSessionView{}, err
	}

	p.mu.Lock()
	p.snap.Generating = false
	p.applySessionLocked(&session, true)
	p.mu.Unlock()
	p.notify()
	return session, nil
}

func (p *BriefingPlayer) applySessionLocked(session *api.BriefingSessionView, forceReplace bool) {
	if session == nil {
		return
	}
	manCopy := session.Manifest
	manCopy.Chapters = append([]api.BriefingChapterManifest(nil), session.Manifest.Chapters...)

	sameBriefing := p.snap.Manifest != nil && p.snap.Manifest.ID == manCopy.ID
	if !sameBriefing || forceReplace {
		p.resetAudioCacheLocked(manCopy.ID)
		p.snap.Manifest = &manCopy
		p.snap.Receipt = nil
		p.snap.HandoffActive = false
		p.snap.ChapterIndex = clampChapterIndex(session.Playback.ChapterIndex, len(manCopy.Chapters))
		p.snap.PlaybackRate = clampBriefingPlaybackRate(session.Playback.PlaybackRate)
		p.setGlobalPositionLocked(session.Playback.PositionMs)
		p.snap.AudioAvailable = manCopy.AudioFormat != api.BriefingAudioFormatScriptOnly
		if p.snap.Status != BriefingStatusPlaying && p.snap.Status != BriefingStatusRecordingBargeIn {
			p.snap.Status = BriefingStatusPaused
			if len(manCopy.Chapters) == 0 {
				p.snap.Status = BriefingStatusIdle
			}
		}
		return
	}
	// Same briefing already loaded: refresh manifest metadata without disturbing active playback.
	p.snap.Manifest = &manCopy
	p.snap.AudioAvailable = manCopy.AudioFormat != api.BriefingAudioFormatScriptOnly
}

func clampChapterIndex(idx, total int) int {
	if total <= 0 || idx < 0 {
		return 0
	}
	if idx >= total {
		return total - 1
	}
	return idx
}

func (p *BriefingPlayer) setGlobalPositionLocked(posMs int64) {
	if p.snap.Manifest == nil || len(p.snap.Manifest.Chapters) == 0 {
		p.snap.ChapterIndex = 0
		p.snap.PositionMs = 0
		p.snap.ChapterPositionMs = 0
		return
	}
	if posMs < 0 {
		posMs = 0
	}
	total := p.snap.Manifest.TotalDurationMs
	if total > 0 && posMs > total {
		posMs = total
	}
	chapters := p.snap.Manifest.Chapters
	chosen := len(chapters) - 1
	for i, ch := range chapters {
		if posMs < ch.EndMs || i == len(chapters)-1 {
			chosen = i
			break
		}
	}
	ch := chapters[chosen]
	chOffset := posMs - ch.StartMs
	if chOffset < 0 {
		chOffset = 0
	}
	if ch.DurationMs > 0 && chOffset > ch.DurationMs {
		chOffset = ch.DurationMs
	}
	p.snap.ChapterIndex = chosen
	p.snap.ChapterPositionMs = chOffset
	p.snap.PositionMs = ch.StartMs + chOffset
}

// Play starts or resumes playback from the current chapter and position.
func (p *BriefingPlayer) Play(ctx context.Context) error {
	cleanupPlay, cleanupAck, cleanupRec := p.stopAllActiveHandles()
	cleanupPlay()
	cleanupAck()
	cleanupRec()

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return context.Canceled
	}
	if p.snap.Manifest == nil || len(p.snap.Manifest.Chapters) == 0 {
		p.mu.Unlock()
		return ErrBriefingNoManifest
	}
	if p.snap.Status == BriefingStatusCompleted {
		p.snap.ChapterIndex = 0
		p.snap.ChapterPositionMs = 0
		p.snap.PositionMs = 0
	}
	p.snap.AudioUnlocked = true
	p.snap.AudioUnlockNeeded = false
	p.snap.SuspendedPaused = false
	p.snap.HandoffActive = false
	p.snap.HostOffline = false
	p.snap.ErrorCode = ""
	p.snap.ErrorMessage = ""
	p.snap.Status = BriefingStatusLoading
	briefingID := p.snap.Manifest.ID
	p.playGen++
	gen := p.playGen
	playCtx, cancel := context.WithCancel(context.Background())
	p.playCancel = cancel
	p.playWG.Add(1)
	p.mu.Unlock()
	p.notify()

	p.launchPlaybackSync(ctx, briefingID, api.BriefingPlaybackCommand{Action: "play"})
	go p.runPlaybackLoop(playCtx, gen)
	return nil
}

// Resume continues paused playback from the current position.
func (p *BriefingPlayer) Resume(ctx context.Context) error {
	return p.Play(ctx)
}

// Pause halts audio playback immediately while retaining exact chapter and timeline position.
func (p *BriefingPlayer) Pause(ctx context.Context) {
	cleanupPlay, _, _ := p.stopPlaybackOnly()
	cleanupPlay()

	p.mu.Lock()
	briefingID := ""
	if p.snap.Manifest != nil {
		briefingID = p.snap.Manifest.ID
		if p.snap.Status == BriefingStatusPlaying || p.snap.Status == BriefingStatusLoading {
			p.snap.Status = BriefingStatusPaused
		}
	}
	p.mu.Unlock()
	p.notify()

	if briefingID != "" {
		p.launchPlaybackSync(ctx, briefingID, api.BriefingPlaybackCommand{Action: "pause"})
	}
}

// SelectChapter jumps to chapterIndex (clamped to manifest bounds) and keeps playing if already active.
func (p *BriefingPlayer) SelectChapter(ctx context.Context, chapterIndex int) error {
	p.mu.Lock()
	if p.snap.Manifest == nil || len(p.snap.Manifest.Chapters) == 0 {
		p.mu.Unlock()
		return ErrBriefingNoManifest
	}
	if p.snap.Status == BriefingStatusRecordingBargeIn || p.snap.Status == BriefingStatusSubmittingBargeIn {
		p.mu.Unlock()
		return ErrBriefingBusy
	}
	wasPlaying := p.snap.Status == BriefingStatusPlaying || p.snap.Status == BriefingStatusLoading
	idx := clampChapterIndex(chapterIndex, len(p.snap.Manifest.Chapters))
	ch := p.snap.Manifest.Chapters[idx]
	p.snap.ChapterIndex = idx
	p.snap.ChapterPositionMs = 0
	p.snap.PositionMs = ch.StartMs
	if p.snap.Status == BriefingStatusCompleted {
		p.snap.Status = BriefingStatusPaused
	}
	briefingID := p.snap.Manifest.ID
	p.mu.Unlock()

	p.launchPlaybackSync(ctx, briefingID, api.BriefingPlaybackCommand{
		Action:       "chapter",
		ChapterIndex: &idx,
	})

	if wasPlaying {
		return p.Play(ctx)
	}
	p.notify()
	return nil
}

// NextChapter advances to the next chapter when available.
func (p *BriefingPlayer) NextChapter(ctx context.Context) error {
	p.mu.Lock()
	if p.snap.Manifest == nil || len(p.snap.Manifest.Chapters) == 0 {
		p.mu.Unlock()
		return ErrBriefingNoManifest
	}
	nextIdx := p.snap.ChapterIndex + 1
	if nextIdx >= len(p.snap.Manifest.Chapters) {
		nextIdx = len(p.snap.Manifest.Chapters) - 1
	}
	p.mu.Unlock()
	return p.SelectChapter(ctx, nextIdx)
}

// PreviousChapter restarts the current chapter when >3s in, or moves to the previous chapter.
func (p *BriefingPlayer) PreviousChapter(ctx context.Context) error {
	p.mu.Lock()
	if p.snap.Manifest == nil || len(p.snap.Manifest.Chapters) == 0 {
		p.mu.Unlock()
		return ErrBriefingNoManifest
	}
	target := p.snap.ChapterIndex
	if p.snap.ChapterPositionMs <= 3000 && target > 0 {
		target--
	}
	p.mu.Unlock()
	return p.SelectChapter(ctx, target)
}

// SeekMs moves playback to a global millisecond position across the briefing.
func (p *BriefingPlayer) SeekMs(ctx context.Context, positionMs int64) error {
	p.mu.Lock()
	if p.snap.Manifest == nil || len(p.snap.Manifest.Chapters) == 0 {
		p.mu.Unlock()
		return ErrBriefingNoManifest
	}
	if p.snap.Status == BriefingStatusRecordingBargeIn || p.snap.Status == BriefingStatusSubmittingBargeIn {
		p.mu.Unlock()
		return ErrBriefingBusy
	}
	wasPlaying := p.snap.Status == BriefingStatusPlaying || p.snap.Status == BriefingStatusLoading
	p.setGlobalPositionLocked(positionMs)
	pos := p.snap.PositionMs
	if p.snap.Status == BriefingStatusCompleted {
		p.snap.Status = BriefingStatusPaused
	}
	briefingID := p.snap.Manifest.ID
	p.mu.Unlock()

	p.launchPlaybackSync(ctx, briefingID, api.BriefingPlaybackCommand{
		Action:     "seek",
		PositionMs: &pos,
	})

	if wasPlaying {
		return p.Play(ctx)
	}
	p.notify()
	return nil
}

// SetRate updates playback speed (clamped to 0.75x..2.0x) dynamically during or before playback.
func (p *BriefingPlayer) SetRate(ctx context.Context, rate float64) {
	clamped := clampBriefingPlaybackRate(rate)
	p.mu.Lock()
	p.snap.PlaybackRate = clamped
	briefingID := ""
	if p.snap.Manifest != nil {
		briefingID = p.snap.Manifest.ID
	}
	p.mu.Unlock()
	p.notify()

	if briefingID != "" {
		p.launchPlaybackSync(ctx, briefingID, api.BriefingPlaybackCommand{
			Action:       "rate",
			PlaybackRate: &clamped,
		})
	}
}

// CycleRate advances playback speed through 1.0x -> 1.25x -> 1.5x -> 2.0x -> 0.75x.
func (p *BriefingPlayer) CycleRate(ctx context.Context) float64 {
	p.mu.Lock()
	next := NextBriefingPlaybackRate(p.snap.PlaybackRate)
	p.mu.Unlock()
	p.SetRate(ctx, next)
	return next
}

// DismissReceipt clears the inline Another Me barge-in receipt card.
func (p *BriefingPlayer) DismissReceipt() {
	p.mu.Lock()
	p.snap.Receipt = nil
	p.snap.HandoffActive = false
	if p.snap.Status == BriefingStatusHandedOff {
		if p.snap.Manifest != nil {
			p.snap.Status = BriefingStatusPaused
		} else {
			p.snap.Status = BriefingStatusIdle
		}
	}
	p.mu.Unlock()
	p.notify()
}

// StartVoiceBargeIn pauses playback immediately (<500ms), verifies microphone permission,
// opens native audio capture, and begins recording a short spoken barge-in clip (capped at 60s).
func (p *BriefingPlayer) StartVoiceBargeIn(ctx context.Context) error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return context.Canceled
	}
	if p.recStarting || p.snap.Status == BriefingStatusRecordingBargeIn || p.snap.Status == BriefingStatusSubmittingBargeIn {
		p.mu.Unlock()
		return ErrBriefingBusy
	}
	p.recStarting = true
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		p.recStarting = false
		p.mu.Unlock()
	}()

	cleanupPlay, cleanupAck, cleanupRec := p.stopAllActiveHandles()
	cleanupPlay()
	cleanupAck()
	cleanupRec()

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return context.Canceled
	}
	recGenBefore := p.recGen
	p.snap.ErrorCode = ""
	p.snap.ErrorMessage = ""
	p.snap.HostOffline = false
	if p.snap.Status == BriefingStatusPlaying || p.snap.Status == BriefingStatusLoading {
		p.snap.Status = BriefingStatusPaused
	}
	p.mu.Unlock()
	p.notify()

	// Check and, when undetermined, request OS microphone authorization.
	perm, permErr := p.deps.Permissions.Check(ctx)
	if permErr != nil {
		p.setError("PERMISSION_DENIED", permErr.Error())
		return permErr
	}
	if perm == PermissionNotDetermined || perm == PermissionUnknown {
		perm, permErr = p.deps.Permissions.Request(ctx)
		if permErr != nil {
			p.setError("PERMISSION_DENIED", permErr.Error())
			return permErr
		}
	}
	if perm != PermissionGranted {
		p.setError("PERMISSION_DENIED", "")
		return ErrPermissionDenied
	}

	capture, err := p.deps.Audio.OpenCapture(ctx, SampleRate, Channels, FrameSamples)
	if err != nil {
		if errors.Is(err, ErrPermissionDenied) || errors.Is(err, ErrPermissionRevoked) {
			p.setError("PERMISSION_DENIED", err.Error())
			return err
		}
		p.setError("AUDIO_CAPTURE_ERROR", err.Error())
		return err
	}

	p.mu.Lock()
	if p.closed || p.recGen != recGenBefore {
		p.mu.Unlock()
		_ = capture.Close()
		return context.Canceled
	}
	p.recGen++
	gen := p.recGen
	recCtx, recCancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	p.recCancel = recCancel
	p.recCapture = capture
	p.recSamples = make([]float32, 0, SampleRate*4)
	p.recSampleRate = SampleRate
	p.recDone = done
	p.snap.Status = BriefingStatusRecordingBargeIn
	p.snap.RecordingLevel = 0
	p.snap.RecordingDurationMs = 0
	p.recWG.Add(1)
	p.mu.Unlock()
	p.notify()

	go p.runBargeInCaptureLoop(recCtx, gen, capture, done)
	return nil
}

func (p *BriefingPlayer) runBargeInCaptureLoop(ctx context.Context, gen uint64, capture AudioCapture, done chan struct{}) {
	defer p.recWG.Done()
	defer close(done)

	maxDur := p.deps.MaxBargeInDuration
	if maxDur <= 0 {
		maxDur = defaultMaxBargeInDuration
	}
	var lastNotify time.Time

	for {
		frame, err := capture.ReadFrame(ctx)
		if err != nil {
			break
		}
		if len(frame.Samples) == 0 {
			continue
		}
		rate := frame.SampleRate
		if rate <= 0 {
			rate = SampleRate
		}
		ch := frame.Channels
		if ch <= 0 {
			ch = Channels
		}
		mono := DownmixToMono(frame.Samples, ch)
		rms := ComputeRMSLevel(mono)
		maxSamples := int(float64(rate) * maxDur.Seconds())
		if maxSamples <= 0 {
			maxSamples = SampleRate * 60
		}

		reachedCap := false
		shouldNotify := false
		p.mu.Lock()
		if p.recGen != gen || p.closed {
			p.mu.Unlock()
			return
		}
		if len(p.recSamples) == 0 {
			p.recSampleRate = rate
		} else if rate != p.recSampleRate && p.recSampleRate > 0 {
			mono = adaptPCM(mono, rate, 1, p.recSampleRate, 1)
		}
		remaining := maxSamples - len(p.recSamples)
		if remaining <= 0 {
			reachedCap = true
		} else {
			if len(mono) > remaining {
				mono = mono[:remaining]
				reachedCap = true
			}
			p.recSamples = append(p.recSamples, mono...)
		}
		p.snap.RecordingLevel = rms
		if p.recSampleRate > 0 {
			p.snap.RecordingDurationMs = int64(len(p.recSamples)) * 1000 / int64(p.recSampleRate)
		}
		now := time.Now()
		if lastNotify.IsZero() || now.Sub(lastNotify) >= levelNotifyThrottle {
			lastNotify = now
			shouldNotify = true
		}
		p.mu.Unlock()

		if shouldNotify {
			p.notify()
		}
		if reachedCap {
			_ = capture.Close()
			return
		}
	}
}

// CancelVoiceBargeIn stops an active barge-in microphone capture without submitting it.
func (p *BriefingPlayer) CancelVoiceBargeIn() {
	cleanupRec, _ := p.stopCaptureOnly()
	cleanupRec()

	p.mu.Lock()
	p.recSamples = nil
	p.snap.RecordingLevel = 0
	p.snap.RecordingDurationMs = 0
	if p.snap.Status == BriefingStatusRecordingBargeIn {
		if p.snap.Manifest != nil {
			p.snap.Status = BriefingStatusPaused
		} else {
			p.snap.Status = BriefingStatusIdle
		}
	}
	p.mu.Unlock()
	p.notify()
}

// CommitVoiceBargeIn finalizes microphone recording, encodes PCM16 WAV, calls local ASR
// (/v1/voice-companion/audio/transcribe), and hands off the transcript via SubmitBargeIn.
func (p *BriefingPlayer) CommitVoiceBargeIn(ctx context.Context, language string) (BargeInReceipt, error) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return BargeInReceipt{}, context.Canceled
	}
	if p.snap.Status == BriefingStatusSubmittingBargeIn {
		p.mu.Unlock()
		return BargeInReceipt{}, ErrBriefingBusy
	}
	p.mu.Unlock()

	cleanupRec, recDone := p.stopCaptureOnly()
	cleanupRec()
	if recDone != nil {
		<-recDone
	}

	bargeCtx, cancel := context.WithCancel(ctx)
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		cancel()
		return BargeInReceipt{}, context.Canceled
	}
	if p.snap.Status == BriefingStatusSubmittingBargeIn {
		p.mu.Unlock()
		cancel()
		return BargeInReceipt{}, ErrBriefingBusy
	}
	samples := append([]float32(nil), p.recSamples...)
	sampleRate := p.recSampleRate
	if sampleRate <= 0 {
		sampleRate = SampleRate
	}
	p.recSamples = nil
	p.snap.RecordingLevel = 0
	p.snap.RecordingDurationMs = 0
	if len(samples) == 0 {
		if p.snap.Manifest != nil {
			p.snap.Status = BriefingStatusPaused
		} else {
			p.snap.Status = BriefingStatusIdle
		}
		p.snap.ErrorCode = "EMPTY_RECORDING"
		p.snap.ErrorMessage = ""
		p.mu.Unlock()
		cancel()
		p.notify()
		return BargeInReceipt{}, ErrEmptyBargeInRecording
	}
	prevCancel := p.bargeInCancel
	p.bargeInGen++
	gen := p.bargeInGen
	p.bargeInCancel = cancel
	p.snap.Status = BriefingStatusSubmittingBargeIn
	p.snap.HostOffline = false
	p.snap.ErrorCode = ""
	p.snap.ErrorMessage = ""
	p.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
	defer func() {
		cancel()
		p.mu.Lock()
		if p.bargeInGen == gen {
			p.bargeInCancel = nil
		}
		p.mu.Unlock()
	}()
	p.notify()

	wavBytes, err := EncodeMonoWAV16(samples, sampleRate)
	if err != nil {
		p.failBargeInForGen(gen, err, "ENCODE_WAV_FAILED")
		return BargeInReceipt{}, err
	}

	cl := p.client()
	if cl == nil {
		p.failBargeInForGen(gen, ErrBriefingHostOffline, "")
		return BargeInReceipt{}, ErrBriefingHostOffline
	}

	tr, err := cl.TranscribeCompanionAudio(bargeCtx, api.CompanionAudioTranscribeRequest{
		AudioWAVBase64: base64.StdEncoding.EncodeToString(wavBytes),
		Language:       strings.TrimSpace(language),
		MimeType:       api.BriefingAudioFormatWAV,
	})
	if err != nil {
		if bargeCtx.Err() != nil {
			return BargeInReceipt{}, bargeCtx.Err()
		}
		p.failBargeInForGen(gen, err, "")
		return BargeInReceipt{}, err
	}

	transcript := strings.TrimSpace(tr.Transcript)
	if transcript == "" {
		p.mu.Lock()
		if p.closed || p.bargeInGen != gen {
			p.mu.Unlock()
			return BargeInReceipt{}, context.Canceled
		}
		if p.snap.Manifest != nil {
			p.snap.Status = BriefingStatusPaused
		} else {
			p.snap.Status = BriefingStatusIdle
		}
		p.snap.ErrorCode = "EMPTY_TRANSCRIPT"
		p.snap.ErrorMessage = ""
		p.mu.Unlock()
		p.notify()
		return BargeInReceipt{}, ErrEmptyBargeInTranscript
	}

	return p.submitBargeInWithGen(bargeCtx, gen, transcript)
}

// SubmitBargeIn sends an utterance (spoken transcript or typed text) to Another Me,
// records the inline receipt, and plays the returned acknowledgement WAV clip when present.
func (p *BriefingPlayer) SubmitBargeIn(ctx context.Context, utterance string) (BargeInReceipt, error) {
	utterance = strings.TrimSpace(utterance)
	if utterance == "" {
		return BargeInReceipt{}, errors.New("voice: barge-in utterance is empty")
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return BargeInReceipt{}, context.Canceled
	}
	if p.snap.Status == BriefingStatusSubmittingBargeIn {
		p.mu.Unlock()
		return BargeInReceipt{}, ErrBriefingBusy
	}
	p.snap.Status = BriefingStatusSubmittingBargeIn
	p.snap.LastUtterance = utterance
	p.snap.HostOffline = false
	p.snap.ErrorCode = ""
	p.snap.ErrorMessage = ""
	bargeCtx, cancel := context.WithCancel(ctx)
	prevCancel := p.bargeInCancel
	p.bargeInGen++
	gen := p.bargeInGen
	p.bargeInCancel = cancel
	p.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
	defer func() {
		cancel()
		p.mu.Lock()
		if p.bargeInGen == gen {
			p.bargeInCancel = nil
		}
		p.mu.Unlock()
	}()

	cleanupPlay, _, _ := p.stopPlaybackOnly()
	cleanupAck := p.stopAckOnly()
	cleanupRec, _ := p.stopCaptureOnly()
	cleanupPlay()
	cleanupAck()
	cleanupRec()
	p.notify()

	return p.submitBargeInWithGen(bargeCtx, gen, utterance)
}

func (p *BriefingPlayer) submitBargeInWithGen(ctx context.Context, gen uint64, utterance string) (BargeInReceipt, error) {
	p.mu.Lock()
	if p.closed || p.bargeInGen != gen {
		p.mu.Unlock()
		return BargeInReceipt{}, context.Canceled
	}
	briefingID := ""
	chapterTitle := ""
	if p.snap.Manifest != nil {
		briefingID = p.snap.Manifest.ID
		if ch, ok := p.snap.CurrentChapter(); ok {
			chapterTitle = ch.Title
		}
	}
	if briefingID == "" {
		briefingID = "briefing_manual"
	}
	if chapterTitle == "" {
		chapterTitle = "Commute Briefing"
	}
	p.snap.LastUtterance = utterance
	p.mu.Unlock()

	cl := p.client()
	tid := p.tenantID()
	if cl == nil || tid == "" {
		p.failBargeInForGen(gen, ErrBriefingHostOffline, "")
		return BargeInReceipt{}, ErrBriefingHostOffline
	}

	// Best-effort sync of playback state machine on the voice companion service.
	if briefingID != "briefing_manual" {
		_, _ = cl.ControlBriefingPlayback(ctx, briefingID, api.BriefingPlaybackCommand{
			Action:    "barge_in",
			Utterance: utterance,
		})
	}

	resp, err := cl.SubmitBriefingBargeIn(ctx, tid, api.BriefingBargeInRequest{
		BriefingID:   briefingID,
		ChapterTitle: chapterTitle,
		Utterance:    utterance,
		IncludeAudio: true,
	})
	if err != nil {
		if ctx.Err() != nil {
			return BargeInReceipt{}, ctx.Err()
		}
		p.failBargeInForGen(gen, err, "")
		return BargeInReceipt{}, err
	}

	receipt := BargeInReceipt{
		RoomID:              resp.RoomID,
		MessageID:           resp.MessageID,
		RunID:               resp.RunID,
		AcknowledgementText: resp.AcknowledgementText,
		Utterance:           utterance,
		ChapterTitle:        chapterTitle,
		CreatedAt:           time.Now(),
	}

	p.mu.Lock()
	if p.closed || p.bargeInGen != gen {
		p.mu.Unlock()
		return receipt, nil
	}
	recCopy := receipt
	p.snap.Receipt = &recCopy
	p.snap.HandoffActive = true
	p.snap.Status = BriefingStatusHandedOff
	p.snap.HostOffline = false
	p.snap.ErrorCode = ""
	p.snap.ErrorMessage = ""
	p.mu.Unlock()
	p.notify()

	if b64 := strings.TrimSpace(resp.AcknowledgementAudioB64); b64 != "" {
		if base64.StdEncoding.DecodedLen(len(b64)) <= maxInlineChapterAudioBytes {
			if raw, decErr := base64.StdEncoding.DecodeString(b64); decErr == nil {
				if wav, wavErr := DecodeWAV(raw); wavErr == nil && len(wav.Samples) > 0 {
					p.playAcknowledgementWAV(wav)
				}
			}
		}
	}

	return receipt, nil
}

// ResumeAfterBargeIn rewinds local playback by 2 seconds (clamped to chapter start / 0),
// syncs complete_handoff best-effort, clears active handoff state, and resumes playback.
func (p *BriefingPlayer) ResumeAfterBargeIn(ctx context.Context) error {
	cleanupAck := p.stopAckOnly()
	cleanupAck()

	p.mu.Lock()
	if p.snap.Manifest == nil || len(p.snap.Manifest.Chapters) == 0 {
		p.snap.HandoffActive = false
		p.snap.Status = BriefingStatusIdle
		p.mu.Unlock()
		p.notify()
		return ErrBriefingNoManifest
	}
	ch, _ := p.snap.CurrentChapter()
	rewoundChPos := p.snap.ChapterPositionMs - BargeInRewindMs
	if rewoundChPos < 0 {
		rewoundChPos = 0
	}
	p.snap.ChapterPositionMs = rewoundChPos
	p.snap.PositionMs = ch.StartMs + rewoundChPos
	p.snap.HandoffActive = false
	briefingID := p.snap.Manifest.ID
	p.mu.Unlock()

	resumeTrue := true
	rewindMs := BargeInRewindMs
	p.launchPlaybackSync(ctx, briefingID, api.BriefingPlaybackCommand{
		Action:   "complete_handoff",
		Resume:   &resumeTrue,
		RewindMs: &rewindMs,
	})

	return p.Play(ctx)
}

// SetSuspended pauses playback and cancels any open mic recording when the app backgrounds.
func (p *BriefingPlayer) SetSuspended(suspended bool) {
	if !suspended {
		p.mu.Lock()
		p.snap.SuspendedPaused = false
		p.mu.Unlock()
		p.notify()
		return
	}

	cleanupPlay, cleanupAck, cleanupRec := p.stopAllActiveHandles()
	cleanupPlay()
	cleanupAck()
	cleanupRec()

	p.mu.Lock()
	changed := false
	switch p.snap.Status {
	case BriefingStatusPlaying, BriefingStatusLoading:
		p.snap.Status = BriefingStatusPaused
		p.snap.SuspendedPaused = true
		changed = true
	case BriefingStatusRecordingBargeIn:
		p.recSamples = nil
		p.snap.RecordingLevel = 0
		p.snap.RecordingDurationMs = 0
		if p.snap.Manifest != nil {
			p.snap.Status = BriefingStatusPaused
		} else {
			p.snap.Status = BriefingStatusIdle
		}
		p.snap.SuspendedPaused = true
		changed = true
	}
	p.mu.Unlock()
	if changed {
		p.notify()
	}
}

// ResetForHostChange stops audio and clears host-bound context, manifest, and cache.
func (p *BriefingPlayer) ResetForHostChange() {
	cleanupPlay, cleanupAck, cleanupRec := p.stopAllActiveHandles()
	cleanupPlay()
	cleanupAck()
	cleanupRec()

	p.mu.Lock()
	p.resetAudioCacheLocked("")
	p.recSamples = nil
	p.snap = BriefingSnapshot{
		Status:       BriefingStatusIdle,
		PlaybackRate: 1.0,
	}
	p.mu.Unlock()
	p.notify()
}

// Close permanently stops playback, acknowledgement audio, and mic capture and waits for exit.
func (p *BriefingPlayer) Close() {
	p.mu.Lock()
	p.closed = true
	baseCancel := p.baseCancel
	p.mu.Unlock()
	if baseCancel != nil {
		baseCancel()
	}

	cleanupPlay, cleanupAck, cleanupRec := p.stopAllActiveHandles()
	cleanupPlay()
	cleanupAck()
	cleanupRec()

	p.playWG.Wait()
	p.ackWG.Wait()
	p.recWG.Wait()
	p.syncWG.Wait()
}

func (p *BriefingPlayer) stopPlaybackOnly() (cleanupPlay func(), _ func(), _ func()) {
	p.mu.Lock()
	p.playGen++
	cancel := p.playCancel
	pb := p.playback
	p.playCancel = nil
	p.playback = nil
	p.mu.Unlock()
	return func() {
		if cancel != nil {
			cancel()
		}
		if pb != nil {
			_ = pb.Close()
		}
	}, func() {}, func() {}
}

func (p *BriefingPlayer) stopAckOnly() func() {
	p.mu.Lock()
	p.ackGen++
	cancel := p.ackCancel
	pb := p.ackPlay
	p.ackCancel = nil
	p.ackPlay = nil
	p.mu.Unlock()
	return func() {
		if cancel != nil {
			cancel()
		}
		if pb != nil {
			_ = pb.Close()
		}
	}
}

func (p *BriefingPlayer) stopCaptureOnly() (func(), chan struct{}) {
	p.mu.Lock()
	p.recGen++
	cancel := p.recCancel
	capRef := p.recCapture
	done := p.recDone
	p.recCancel = nil
	p.recCapture = nil
	p.recDone = nil
	p.mu.Unlock()
	return func() {
		if cancel != nil {
			cancel()
		}
		if capRef != nil {
			_ = capRef.Close()
		}
	}, done
}

func (p *BriefingPlayer) stopBargeInOnly() func() {
	p.mu.Lock()
	p.bargeInGen++
	cancel := p.bargeInCancel
	p.bargeInCancel = nil
	p.mu.Unlock()
	return func() {
		if cancel != nil {
			cancel()
		}
	}
}

func (p *BriefingPlayer) stopAllActiveHandles() (func(), func(), func()) {
	cleanupPlay, _, _ := p.stopPlaybackOnly()
	cleanupAck := p.stopAckOnly()
	cleanupRec, _ := p.stopCaptureOnly()
	cleanupBarge := p.stopBargeInOnly()
	return cleanupPlay, cleanupAck, func() {
		cleanupRec()
		cleanupBarge()
	}
}

func (p *BriefingPlayer) setError(code, msg string) {
	p.mu.Lock()
	p.snap.ErrorCode = code
	p.snap.ErrorMessage = msg
	p.mu.Unlock()
	p.notify()
}

func (p *BriefingPlayer) failBargeInForGen(gen uint64, err error, fallbackCode string) {
	p.mu.Lock()
	if p.closed || p.bargeInGen != gen {
		p.mu.Unlock()
		return
	}
	if p.snap.Manifest != nil {
		p.snap.Status = BriefingStatusPaused
	} else {
		p.snap.Status = BriefingStatusIdle
	}
	if errors.Is(err, ErrBriefingHostOffline) || api.IsHostUnreachableError(err) {
		p.snap.HostOffline = true
		p.snap.ErrorCode = ""
		p.snap.ErrorMessage = ""
	} else {
		p.recordErrorLocked(err)
		if p.snap.ErrorCode == "" && fallbackCode != "" {
			p.snap.ErrorCode = fallbackCode
		}
	}
	p.mu.Unlock()
	p.notify()
}

func (p *BriefingPlayer) recordErrorLocked(err error) {
	if err == nil {
		return
	}
	if errors.Is(err, ErrBriefingHostOffline) || api.IsHostUnreachableError(err) {
		p.snap.HostOffline = true
		p.snap.ErrorCode = ""
		p.snap.ErrorMessage = ""
		return
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		p.snap.ErrorCode = apiErr.Code
		p.snap.ErrorMessage = apiErr.Message
		return
	}
	p.snap.ErrorCode = "BRIEFING_ERROR"
	p.snap.ErrorMessage = err.Error()
}

func isNotFoundAPIError(err error) bool {
	var apiErr *api.APIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound
}

func (p *BriefingPlayer) launchPlaybackSync(ctx context.Context, briefingID string, cmd api.BriefingPlaybackCommand) {
	cl := p.client()
	if cl == nil || strings.TrimSpace(briefingID) == "" {
		return
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	baseCtx := p.baseCtx
	p.syncWG.Add(1)
	p.mu.Unlock()

	go func() {
		defer p.syncWG.Done()
		parent := baseCtx
		if parent == nil {
			parent = context.Background()
		}
		reqCtx, cancel := context.WithTimeout(parent, 5*time.Second)
		defer cancel()
		if ctx != nil {
			stopCancel := context.AfterFunc(ctx, cancel)
			defer stopCancel()
		}
		_, _ = cl.ControlBriefingPlayback(reqCtx, briefingID, cmd)
	}()
}

func (p *BriefingPlayer) resolveChapterWAV(ctx context.Context, manifest api.BriefingPodcastManifest, ch api.BriefingChapterManifest) (*WAVAudio, error) {
	p.mu.Lock()
	if p.audioCacheID == manifest.ID {
		if cached, ok := p.audioCache[ch.Index]; ok {
			p.audioCacheTick++
			p.audioCacheLRU[ch.Index] = p.audioCacheTick
			p.mu.Unlock()
			return cached, nil
		}
	}
	p.mu.Unlock()

	if manifest.AudioFormat == api.BriefingAudioFormatScriptOnly {
		return nil, nil
	}

	var rawWAV []byte
	var fetchErr error
	if cl := p.client(); cl != nil && strings.TrimSpace(manifest.ID) != "" {
		rawWAV, _, fetchErr = cl.GetBriefingChapterAudio(ctx, manifest.ID, ch.Index, "")
		if fetchErr != nil && ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}

	// Transparent fallback to inline chapter.AudioBase64 if binary stream route is
	// unavailable (404/501) or client is absent.
	if len(rawWAV) == 0 {
		if trimmedB64 := strings.TrimSpace(ch.AudioBase64); trimmedB64 != "" {
			if base64.StdEncoding.DecodedLen(len(trimmedB64)) > maxInlineChapterAudioBytes {
				return nil, errors.New("voice: inline chapter audio exceeds safety limit")
			}
			decoded, b64Err := base64.StdEncoding.DecodeString(trimmedB64)
			if b64Err == nil && len(decoded) > 0 {
				rawWAV = decoded
				fetchErr = nil
			}
		}
	}

	if len(rawWAV) == 0 {
		if fetchErr != nil {
			var apiErr *api.APIError
			if errors.As(fetchErr, &apiErr) && (apiErr.StatusCode == http.StatusNotFound || apiErr.StatusCode == http.StatusNotImplemented) {
				// Graceful script-only degradation when chapter audio is absent.
				return nil, nil
			}
			return nil, fetchErr
		}
		return nil, nil
	}

	wav, err := DecodeWAV(rawWAV)
	if err != nil {
		return nil, err
	}

	p.mu.Lock()
	// Drop redundant base64 copy on the in-memory manifest once decoded PCM is available.
	if p.snap.Manifest != nil && p.snap.Manifest.ID == manifest.ID {
		for i := range p.snap.Manifest.Chapters {
			if p.snap.Manifest.Chapters[i].Index == ch.Index && p.snap.Manifest.Chapters[i].AudioBase64 != "" {
				p.snap.Manifest.Chapters[i].AudioBase64 = ""
			}
		}
	}
	if p.audioCacheID != manifest.ID {
		p.resetAudioCacheLocked(manifest.ID)
	}
	wavCopy := wav
	entryBytes := wavMemoryBytes(&wavCopy)
	budget := p.deps.MaxAudioCacheBytes
	if budget <= 0 {
		budget = defaultMaxAudioCacheBytes
	}
	if entryBytes <= budget {
		if prev, exists := p.audioCache[ch.Index]; exists {
			p.audioCacheBytes -= wavMemoryBytes(prev)
		}
		p.audioCache[ch.Index] = &wavCopy
		p.audioCacheBytes += entryBytes
		p.audioCacheTick++
		p.audioCacheLRU[ch.Index] = p.audioCacheTick
		p.evictAudioCacheLocked(ch.Index)
	}
	p.mu.Unlock()
	return &wavCopy, nil
}

func (p *BriefingPlayer) runPlaybackLoop(ctx context.Context, gen uint64) {
	defer p.playWG.Done()

	for {
		if ctx.Err() != nil {
			return
		}
		p.mu.Lock()
		if p.closed || p.playGen != gen || p.snap.Manifest == nil || len(p.snap.Manifest.Chapters) == 0 {
			p.mu.Unlock()
			return
		}
		manifest := *p.snap.Manifest
		manifest.Chapters = append([]api.BriefingChapterManifest(nil), p.snap.Manifest.Chapters...)
		chIdx := clampChapterIndex(p.snap.ChapterIndex, len(manifest.Chapters))
		ch := manifest.Chapters[chIdx]
		startOffsetMs := p.snap.ChapterPositionMs
		p.mu.Unlock()

		wav, err := p.resolveChapterWAV(ctx, manifest, ch)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			p.mu.Lock()
			if p.playGen == gen {
				p.snap.Status = BriefingStatusPaused
				p.recordErrorLocked(err)
			}
			p.mu.Unlock()
			p.notify()
			return
		}

		p.mu.Lock()
		if p.closed || p.playGen != gen {
			p.mu.Unlock()
			return
		}
		p.snap.Status = BriefingStatusPlaying
		p.snap.AudioAvailable = wav != nil
		p.mu.Unlock()
		p.notify()

		var completed bool
		if wav != nil && len(wav.Samples) > 0 {
			completed = p.streamChapterWAV(ctx, gen, ch, wav, startOffsetMs)
		} else {
			completed = p.streamScriptOnlyChapter(ctx, gen, ch, startOffsetMs)
		}
		if !completed || ctx.Err() != nil {
			return
		}

		// Advance to next chapter or mark briefing completed.
		p.mu.Lock()
		if p.closed || p.playGen != gen {
			p.mu.Unlock()
			return
		}
		if chIdx+1 < len(manifest.Chapters) {
			nextCh := manifest.Chapters[chIdx+1]
			p.snap.ChapterIndex = chIdx + 1
			p.snap.ChapterPositionMs = 0
			p.snap.PositionMs = nextCh.StartMs
			p.mu.Unlock()
			p.notify()
			continue
		}
		p.snap.Status = BriefingStatusCompleted
		if manifest.TotalDurationMs > 0 {
			p.snap.PositionMs = manifest.TotalDurationMs
		} else {
			p.snap.PositionMs = ch.EndMs
		}
		p.snap.ChapterPositionMs = ch.DurationMs
		p.mu.Unlock()
		p.notify()
		return
	}
}

func (p *BriefingPlayer) streamChapterWAV(ctx context.Context, gen uint64, ch api.BriefingChapterManifest, wav *WAVAudio, startOffsetMs int64) bool {
	pb, err := p.deps.Audio.OpenPlayback(ctx, wav.SampleRate, wav.Channels)
	if err != nil {
		p.mu.Lock()
		if p.playGen == gen {
			p.snap.Status = BriefingStatusPaused
			p.snap.AudioUnlockNeeded = true
			p.snap.ErrorCode = "AUDIO_PLAYBACK_ERROR"
			p.snap.ErrorMessage = err.Error()
		}
		p.mu.Unlock()
		p.notify()
		return false
	}

	p.mu.Lock()
	if p.closed || p.playGen != gen {
		p.mu.Unlock()
		_ = pb.Close()
		return false
	}
	p.snap.AudioUnlockNeeded = false
	p.playback = pb
	p.mu.Unlock()

	defer func() {
		p.mu.Lock()
		if p.playback == pb {
			p.playback = nil
		}
		p.mu.Unlock()
		_ = pb.Close()
	}()

	chunkDur := p.deps.ChunkInterval
	if chunkDur <= 0 {
		chunkDur = defaultBriefingChunkInterval
	}
	outFrames := int(time.Duration(wav.SampleRate) * chunkDur / time.Second)
	if outFrames < 1 {
		outFrames = 1
	}
	totalFrames := len(wav.Samples) / wav.Channels
	srcPos := float64(startOffsetMs) * float64(wav.SampleRate) / 1000.0
	if srcPos < 0 {
		srcPos = 0
	}
	if srcPos >= float64(totalFrames) {
		return true
	}

	ticker := time.NewTicker(chunkDur)
	defer ticker.Stop()

	outBuf := make([]float32, outFrames*wav.Channels)
	var lastNotify time.Time

	for {
		p.mu.Lock()
		if p.closed || p.playGen != gen {
			p.mu.Unlock()
			return false
		}
		rate := clampBriefingPlaybackRate(p.snap.PlaybackRate)
		p.mu.Unlock()

		remainingSrc := float64(totalFrames) - srcPos
		if remainingSrc <= 0 {
			return true
		}

		framesToEmit := outFrames
		if maxOut := int(math.Ceil(remainingSrc / rate)); maxOut < framesToEmit {
			framesToEmit = maxOut
		}
		if framesToEmit <= 0 {
			return true
		}

		chunk := outBuf[:framesToEmit*wav.Channels]
		if math.Abs(rate-1.0) < 0.001 {
			baseFrame := int(math.Round(srcPos))
			if baseFrame+framesToEmit > totalFrames {
				framesToEmit = totalFrames - baseFrame
				if framesToEmit <= 0 {
					return true
				}
				chunk = outBuf[:framesToEmit*wav.Channels]
			}
			copy(chunk, wav.Samples[baseFrame*wav.Channels:(baseFrame+framesToEmit)*wav.Channels])
		} else {
			for f := 0; f < framesToEmit; f++ {
				pos := srcPos + float64(f)*rate
				i0 := int(pos)
				if i0 >= totalFrames {
					i0 = totalFrames - 1
				}
				i1 := i0 + 1
				if i1 >= totalFrames {
					i1 = totalFrames - 1
				}
				frac := float32(pos - float64(i0))
				for c := 0; c < wav.Channels; c++ {
					a := wav.Samples[i0*wav.Channels+c]
					b := wav.Samples[i1*wav.Channels+c]
					chunk[f*wav.Channels+c] = a + (b-a)*frac
				}
			}
		}

		if err := pb.WriteSamples(chunk, wav.SampleRate, wav.Channels); err != nil {
			if ctx.Err() != nil {
				return false
			}
			return false
		}

		srcPos += float64(framesToEmit) * rate
		if srcPos > float64(totalFrames) {
			srcPos = float64(totalFrames)
		}
		chPosMs := int64(srcPos * 1000.0 / float64(wav.SampleRate))

		shouldNotify := false
		p.mu.Lock()
		if p.playGen == gen && !p.closed {
			p.snap.ChapterPositionMs = chPosMs
			p.snap.PositionMs = ch.StartMs + chPosMs
			now := time.Now()
			if lastNotify.IsZero() || now.Sub(lastNotify) >= briefingProgressNotifyStep {
				lastNotify = now
				shouldNotify = true
			}
		}
		p.mu.Unlock()
		if shouldNotify {
			p.notify()
		}

		if srcPos >= float64(totalFrames) {
			return true
		}

		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		}
	}
}

func (p *BriefingPlayer) streamScriptOnlyChapter(ctx context.Context, gen uint64, ch api.BriefingChapterManifest, startOffsetMs int64) bool {
	durMs := ch.DurationMs
	if durMs <= 0 {
		durMs = 5000
	}
	curMs := startOffsetMs
	if curMs < 0 {
		curMs = 0
	}
	if curMs >= durMs {
		return true
	}

	stepDur := p.deps.ChunkInterval
	if stepDur <= 0 {
		stepDur = defaultBriefingChunkInterval
	}
	ticker := time.NewTicker(stepDur)
	defer ticker.Stop()

	var lastNotify time.Time
	for curMs < durMs {
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		}

		shouldNotify := false
		p.mu.Lock()
		if p.closed || p.playGen != gen {
			p.mu.Unlock()
			return false
		}
		rate := clampBriefingPlaybackRate(p.snap.PlaybackRate)
		delta := int64(math.Round(float64(stepDur.Milliseconds()) * rate))
		if delta < 1 {
			delta = 1
		}
		curMs += delta
		if curMs > durMs {
			curMs = durMs
		}
		p.snap.ChapterPositionMs = curMs
		p.snap.PositionMs = ch.StartMs + curMs
		now := time.Now()
		if lastNotify.IsZero() || now.Sub(lastNotify) >= briefingProgressNotifyStep {
			lastNotify = now
			shouldNotify = true
		}
		p.mu.Unlock()
		if shouldNotify {
			p.notify()
		}
	}
	return true
}

func (p *BriefingPlayer) playAcknowledgementWAV(wav WAVAudio) {
	cleanupPrev := p.stopAckOnly()
	cleanupPrev()

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.ackGen++
	gen := p.ackGen
	ackCtx, cancel := context.WithCancel(context.Background())
	p.ackCancel = cancel
	p.ackWG.Add(1)
	p.mu.Unlock()

	go func() {
		defer p.ackWG.Done()
		pb, err := p.deps.Audio.OpenPlayback(ackCtx, wav.SampleRate, wav.Channels)
		if err != nil {
			return
		}
		p.mu.Lock()
		if p.closed || p.ackGen != gen {
			p.mu.Unlock()
			_ = pb.Close()
			return
		}
		p.ackPlay = pb
		p.mu.Unlock()

		defer func() {
			p.mu.Lock()
			if p.ackPlay == pb {
				p.ackPlay = nil
			}
			p.mu.Unlock()
			_ = pb.Close()
		}()

		chunkDur := p.deps.ChunkInterval
		if chunkDur <= 0 {
			chunkDur = defaultBriefingChunkInterval
		}
		chunkFrames := int(time.Duration(wav.SampleRate) * chunkDur / time.Second)
		if chunkFrames < 1 {
			chunkFrames = 1
		}
		stride := chunkFrames * wav.Channels
		ticker := time.NewTicker(chunkDur)
		defer ticker.Stop()

		for off := 0; off < len(wav.Samples); off += stride {
			end := off + stride
			if end > len(wav.Samples) {
				end = len(wav.Samples)
			}
			if err := pb.WriteSamples(wav.Samples[off:end], wav.SampleRate, wav.Channels); err != nil {
				return
			}
			if end >= len(wav.Samples) {
				break
			}
			select {
			case <-ackCtx.Done():
				return
			case <-ticker.C:
			}
		}

		p.mu.Lock()
		if !p.closed && p.ackGen == gen {
			p.snap.AckAudioPlayed++
		}
		p.mu.Unlock()
		p.notify()
	}()
}
