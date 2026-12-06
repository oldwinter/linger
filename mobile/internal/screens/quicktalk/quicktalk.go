// Package quicktalk implements LingerX Mobile's Quick-Talk / Lock-Screen Intercom
// modal sheet (opened via lingerx://talk) with a 4-beat flow:
// Listening -> Connecting Mac -> Speaking (or Queued/Offline) -> Auto-dismiss.
package quicktalk

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/mobile"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/layout"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/theme"
	voicecore "github.com/oldwinter/linger/mobile/internal/voice"
)

// Beat identifies the current phase of the 4-beat Quick-Talk Intercom flow.
type Beat string

const (
	BeatIdle          Beat = "idle"
	BeatListening     Beat = "listening"
	BeatConnectingMac Beat = "connecting_mac"
	BeatSpeaking      Beat = "speaking"
	BeatQueued        Beat = "queued"
)

const (
	// DefaultIdleDismissTimeout auto-dismisses the intercom sheet after 120s idle.
	DefaultIdleDismissTimeout = 120 * time.Second

	defaultChunkInterval       = 20 * time.Millisecond
	defaultMaxRecordDuration   = 60 * time.Second
	primaryTalkButtonMinHeight = float32(50)
	dockActionMinHeight        = float32(48)
	levelNotifyThrottle        = 80 * time.Millisecond
)

var (
	// ErrEmptyRecording indicates no microphone audio frames were captured.
	ErrEmptyRecording = errors.New("quicktalk: empty audio recording")
	// ErrEmptyTranscript indicates local ASR returned an empty transcript.
	ErrEmptyTranscript = errors.New("quicktalk: empty transcript")
	// ErrVoiceCallActive indicates Quick-Talk audio capture is blocked while a Live Voice call owns audio focus.
	ErrVoiceCallActive = errors.New("quicktalk: live voice call is active")
	// ErrBusy indicates a Quick-Talk capture or submission is already in progress.
	ErrBusy = errors.New("quicktalk: operation already in progress")
)

// Snapshot is an immutable thread-safe view of the Quick-Talk Intercom state.
type Snapshot struct {
	Open                bool
	Beat                Beat
	Source              string
	Recording           bool
	RecordingLevel      float32
	RecordingDurationMs int64
	LastUtterance       string
	ReplyText           string
	RoomID              string
	MessageID           string
	RunID               string
	FriendlyStatus      string
	MacAsleep           bool
	AudioPlaying        bool
	AudioPlayedCount    int
	ErrorCode           string
	ErrorText           string
	PendingQueueCount   int
	PrefilledFromLink   bool
}

// Deps configures store access, audio capture/playback, permissions, and timers.
type Deps struct {
	Store              *state.AppStore
	Audio              voicecore.AudioDevice
	Permissions        voicecore.MicPermissionProvider
	IsVoiceCallActive  func() bool
	OnOpenRoom         func(roomID string)
	ShowToast          func(string)
	IdleDismissTimeout time.Duration
	ChunkInterval      time.Duration
	QuickAskTimeoutMs  int
}

// Screen owns the Quick-Talk / Lock-Screen Intercom modal sheet and audio lifecycle.
type Screen struct {
	store             *state.AppStore
	audio             voicecore.AudioDevice
	perms             voicecore.MicPermissionProvider
	isVoiceCallActive func() bool
	onOpenRoom        func(roomID string)
	showToast         func(string)
	idleTimeout       time.Duration
	chunkDur          time.Duration
	askTimeout        int

	mu                  sync.Mutex
	closed              bool
	open                bool
	wasOpen             bool
	sheetOpen           bool // UI-thread-only pointer for mobile.Sheet identity
	clearDraftPending   bool
	prefillDraftPending bool
	prefillDraft        string
	textDraft           string // UI-thread-only TextInput binding
	lastSuspended       bool
	snap                Snapshot

	// Active microphone capture state.
	recStarting   bool
	recGen        uint64
	recCancel     context.CancelFunc
	recCapture    voicecore.AudioCapture
	recSamples    []float32
	recSampleRate int
	recDone       chan struct{}
	recWG         sync.WaitGroup

	// Active reply WAV playback state.
	playGen    uint64
	playCancel context.CancelFunc
	playback   voicecore.AudioPlayback
	playWG     sync.WaitGroup

	// Active quick-ask network request generation & cancel.
	reqGen          uint64
	reqCancel       context.CancelFunc
	actionLaunching bool
	flushing        bool

	// Auto-dismiss idle timer.
	idleGen   uint64
	idleTimer *time.Timer

	bgWG sync.WaitGroup
}

// New creates a Quick-Talk Intercom Screen without starting goroutines, timers, or I/O.
func New(deps Deps) *Screen {
	audioDev := deps.Audio
	if audioDev == nil {
		audioDev = voicecore.DefaultAudioDevice()
	}
	perms := deps.Permissions
	if perms == nil {
		perms = voicecore.SystemMicPermission{}
	}
	idleTimeout := deps.IdleDismissTimeout
	if idleTimeout <= 0 {
		idleTimeout = DefaultIdleDismissTimeout
	}
	chunkDur := deps.ChunkInterval
	if chunkDur <= 0 {
		chunkDur = defaultChunkInterval
	}
	askTimeout := deps.QuickAskTimeoutMs
	if askTimeout <= 0 {
		askTimeout = api.DefaultQuickAskTimeoutMs
	}
	return &Screen{
		store:             deps.Store,
		audio:             audioDev,
		perms:             perms,
		isVoiceCallActive: deps.IsVoiceCallActive,
		onOpenRoom:        deps.OnOpenRoom,
		showToast:         deps.ShowToast,
		idleTimeout:       idleTimeout,
		chunkDur:          chunkDur,
		askTimeout:        askTimeout,
		snap: Snapshot{
			Beat:   BeatIdle,
			Source: api.QuickAskSourceMobile,
		},
	}
}

func (s *Screen) voiceCallActive() bool {
	return s.isVoiceCallActive != nil && s.isVoiceCallActive()
}

func (s *Screen) notifyStore() {
	if s.store != nil {
		s.store.Notify()
	}
}

func (s *Screen) launchAsync(fn func()) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.bgWG.Add(1)
	s.mu.Unlock()
	go func() {
		defer s.bgWG.Done()
		fn()
	}()
}

// Snapshot returns a thread-safe copy of the Quick-Talk Intercom state.
func (s *Screen) Snapshot() Snapshot {
	s.mu.Lock()
	cp := s.snap
	cp.Open = s.open
	s.mu.Unlock()
	if s.store != nil {
		cp.PendingQueueCount = s.store.Snapshot().PendingQuickAsks
	}
	return cp
}

// IsOpen reports whether the Quick-Talk sheet is currently presented.
func (s *Screen) IsOpen() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.open
}

// IsAudioActive reports whether Quick-Talk is currently recording or speaking reply audio.
func (s *Screen) IsAudioActive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snap.Recording || s.snap.AudioPlaying
}

// Open presents the Quick-Talk sheet. If utterance is non-empty (e.g. from
// lingerx://talk?utterance=...&source=action_button), it pre-fills the composer
// draft for explicit user review and confirmation without ever auto-submitting.
func (s *Screen) Open(utterance, source string) {
	cleanupRec, cleanupPlay, cleanupReq := s.stopAllHandles()
	cleanupRec()
	cleanupPlay()
	cleanupReq()

	src := api.NormalizeQuickAskSource(source)
	utt := strings.TrimSpace(utterance)

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.open = true
	if utt != "" {
		s.clearDraftPending = false
		s.prefillDraftPending = true
		s.prefillDraft = utt
	} else {
		s.prefillDraftPending = false
		s.prefillDraft = ""
	}
	s.snap = Snapshot{
		Open:              true,
		Beat:              BeatListening,
		Source:            src,
		PrefilledFromLink: utt != "",
	}
	s.armIdleTimerLocked()
	s.mu.Unlock()
	s.notifyStore()
}

// Dismiss closes the Quick-Talk sheet and stops any active mic capture, reply audio, or idle timer.
func (s *Screen) Dismiss() {
	cleanupRec, cleanupPlay, cleanupReq := s.stopAllHandles()
	cleanupRec()
	cleanupPlay()
	cleanupReq()

	s.mu.Lock()
	s.cancelIdleTimerLocked()
	s.open = false
	s.wasOpen = false
	s.prefillDraftPending = false
	s.prefillDraft = ""
	s.recSamples = nil
	s.snap.Open = false
	s.snap.Beat = BeatIdle
	s.snap.Recording = false
	s.snap.RecordingLevel = 0
	s.snap.RecordingDurationMs = 0
	s.snap.AudioPlaying = false
	s.snap.PrefilledFromLink = false
	s.mu.Unlock()
	s.notifyStore()
}

// StopAudio halts active reply WAV playback cleanly and arms the idle auto-dismiss timer.
func (s *Screen) StopAudio() {
	cleanupPlay := s.stopPlaybackOnly()
	cleanupPlay()

	s.mu.Lock()
	s.snap.AudioPlaying = false
	if s.open {
		s.armIdleTimerLocked()
	}
	s.mu.Unlock()
	s.notifyStore()
}

// ResetForSpeakingAgain returns to BeatListening cleanly so the user can ask a follow-up.
func (s *Screen) ResetForSpeakingAgain() {
	cleanupRec, cleanupPlay, cleanupReq := s.stopAllHandles()
	cleanupRec()
	cleanupPlay()
	cleanupReq()

	s.mu.Lock()
	if !s.open {
		s.mu.Unlock()
		return
	}
	src := s.snap.Source
	s.prefillDraftPending = false
	s.prefillDraft = ""
	s.snap = Snapshot{
		Open:   true,
		Beat:   BeatListening,
		Source: src,
	}
	s.armIdleTimerLocked()
	s.mu.Unlock()
	s.notifyStore()
}

// SetSuspended stops active capture/playback when the OS backgrounds the app.
func (s *Screen) SetSuspended(suspended bool) {
	s.mu.Lock()
	s.lastSuspended = suspended
	s.mu.Unlock()
	if !suspended {
		return
	}
	cleanupRec, _ := s.stopCaptureOnly()
	cleanupPlay := s.stopPlaybackOnly()
	cleanupRec()
	cleanupPlay()

	s.mu.Lock()
	changed := false
	if s.snap.Recording {
		s.recSamples = nil
		s.snap.Recording = false
		s.snap.RecordingLevel = 0
		s.snap.RecordingDurationMs = 0
		changed = true
	}
	if s.snap.AudioPlaying {
		s.snap.AudioPlaying = false
		changed = true
	}
	s.mu.Unlock()
	if changed {
		s.notifyStore()
	}
}

// ResetForHostChange stops active audio and dismisses host-bound intercom state.
func (s *Screen) ResetForHostChange() {
	s.mu.Lock()
	s.clearDraftPending = true
	s.mu.Unlock()
	s.Dismiss()
}

// Close permanently stops capture, playback, idle timers, and waits for goroutines.
func (s *Screen) Close() {
	s.mu.Lock()
	s.closed = true
	s.open = false
	s.wasOpen = false
	s.cancelIdleTimerLocked()
	s.mu.Unlock()

	cleanupRec, cleanupPlay, cleanupReq := s.stopAllHandles()
	cleanupRec()
	cleanupPlay()
	cleanupReq()

	s.recWG.Wait()
	s.playWG.Wait()
	s.bgWG.Wait()
}

func (s *Screen) ensureMicPermission(ctx context.Context) error {
	if s.perms == nil {
		return nil
	}
	status, err := s.perms.Check(ctx)
	if err != nil {
		return err
	}
	if status == voicecore.PermissionGranted {
		return nil
	}
	if status == voicecore.PermissionDenied {
		return voicecore.ErrPermissionDenied
	}
	next, err := s.perms.Request(ctx)
	if err != nil {
		return err
	}
	if next != voicecore.PermissionGranted {
		return voicecore.ErrPermissionDenied
	}
	return nil
}

func (s *Screen) launchAction(fn func()) {
	s.mu.Lock()
	if s.closed || s.actionLaunching {
		s.mu.Unlock()
		return
	}
	s.actionLaunching = true
	s.bgWG.Add(1)
	s.mu.Unlock()
	go func() {
		defer func() {
			s.mu.Lock()
			s.actionLaunching = false
			s.mu.Unlock()
			s.bgWG.Done()
		}()
		fn()
	}()
}

// StartListening requests microphone access and begins streaming PCM frames with a live RMS meter.
func (s *Screen) StartListening(ctx context.Context) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return context.Canceled
	}
	if s.recStarting || s.snap.Recording || s.snap.Beat == BeatConnectingMac {
		s.mu.Unlock()
		return ErrBusy
	}
	s.recStarting = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.recStarting = false
		s.mu.Unlock()
	}()

	cleanupRec, cleanupPlay, cleanupReq := s.stopAllHandles()
	cleanupRec()
	cleanupPlay()
	cleanupReq()

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return context.Canceled
	}
	recGenBefore := s.recGen
	s.mu.Unlock()

	if s.voiceCallActive() {
		s.mu.Lock()
		s.snap.Beat = BeatListening
		s.snap.Recording = false
		s.snap.ErrorCode = "VOICE_CALL_ACTIVE"
		s.snap.ErrorText = i18n.T("quicktalk.err.voice_call_active")
		if s.open {
			s.armIdleTimerLocked()
		}
		s.mu.Unlock()
		s.notifyStore()
		return ErrVoiceCallActive
	}

	if err := s.ensureMicPermission(ctx); err != nil {
		s.mu.Lock()
		if !s.closed && s.recGen == recGenBefore {
			s.snap.Beat = BeatListening
			s.snap.Recording = false
			s.snap.ErrorCode = "MIC_DENIED"
			s.snap.ErrorText = i18n.T("quicktalk.err.mic_denied")
			if s.open {
				s.armIdleTimerLocked()
			}
		}
		s.mu.Unlock()
		s.notifyStore()
		return err
	}

	recCtx, cancel := context.WithCancel(context.Background())
	capture, err := s.audio.OpenCapture(recCtx, voicecore.SampleRate, voicecore.Channels, voicecore.FrameSamples)
	if err != nil {
		cancel()
		s.mu.Lock()
		if !s.closed && s.recGen == recGenBefore {
			s.snap.Beat = BeatListening
			s.snap.Recording = false
			s.snap.ErrorCode = "MIC_DENIED"
			s.snap.ErrorText = i18n.T("quicktalk.err.mic_denied")
			if s.open {
				s.armIdleTimerLocked()
			}
		}
		s.mu.Unlock()
		s.notifyStore()
		return err
	}

	doneCh := make(chan struct{})
	s.mu.Lock()
	if s.closed || s.recGen != recGenBefore {
		s.mu.Unlock()
		cancel()
		_ = capture.Close()
		return context.Canceled
	}
	s.cancelIdleTimerLocked()
	s.recGen++
	gen := s.recGen
	s.recCancel = cancel
	s.recCapture = capture
	s.recSamples = nil
	s.recSampleRate = voicecore.SampleRate
	s.recDone = doneCh
	s.snap.Beat = BeatListening
	s.snap.Recording = true
	s.snap.RecordingLevel = 0
	s.snap.RecordingDurationMs = 0
	s.snap.ErrorCode = ""
	s.snap.ErrorText = ""
	s.snap.MacAsleep = false
	s.recWG.Add(1)
	s.mu.Unlock()
	s.notifyStore()

	go s.runCaptureLoop(recCtx, gen, capture, doneCh)
	return nil
}

func (s *Screen) runCaptureLoop(ctx context.Context, gen uint64, capture voicecore.AudioCapture, doneCh chan struct{}) {
	defer func() {
		close(doneCh)
		s.recWG.Done()
	}()
	maxSamples := int(defaultMaxRecordDuration/time.Second) * voicecore.SampleRate
	var lastNotify time.Time

	for {
		frame, err := capture.ReadFrame(ctx)
		if err != nil {
			return
		}
		if len(frame.Samples) == 0 {
			continue
		}
		ch := frame.Channels
		if ch <= 0 {
			ch = 1
		}
		rate := frame.SampleRate
		if rate <= 0 {
			rate = voicecore.SampleRate
		}
		mono := voicecore.DownmixToMono(frame.Samples, ch)
		rms := computeRMS(mono)

		reachedCap := false
		shouldNotify := false
		s.mu.Lock()
		if s.recGen != gen || s.closed {
			s.mu.Unlock()
			return
		}
		if len(s.recSamples) == 0 {
			s.recSampleRate = rate
		}
		remaining := maxSamples - len(s.recSamples)
		if remaining <= 0 {
			reachedCap = true
		} else {
			if len(mono) > remaining {
				mono = mono[:remaining]
				reachedCap = true
			}
			s.recSamples = append(s.recSamples, mono...)
		}
		s.snap.RecordingLevel = rms
		if s.recSampleRate > 0 {
			s.snap.RecordingDurationMs = int64(len(s.recSamples)) * 1000 / int64(s.recSampleRate)
		}
		now := time.Now()
		if lastNotify.IsZero() || now.Sub(lastNotify) >= levelNotifyThrottle {
			lastNotify = now
			shouldNotify = true
		}
		s.mu.Unlock()

		if shouldNotify {
			s.notifyStore()
		}
		if reachedCap {
			_ = capture.Close()
			return
		}
	}
}

// CancelListening stops an active recording without transcribing or submitting.
func (s *Screen) CancelListening() {
	cleanupRec, _ := s.stopCaptureOnly()
	cleanupRec()

	s.mu.Lock()
	s.recSamples = nil
	s.snap.Recording = false
	s.snap.RecordingLevel = 0
	s.snap.RecordingDurationMs = 0
	s.snap.Beat = BeatListening
	if s.open {
		s.armIdleTimerLocked()
	}
	s.mu.Unlock()
	s.notifyStore()
}

// CommitVoice finalizes microphone capture, encodes PCM16 WAV, transcribes via
// POST /v1/voice-companion/audio/transcribe, and submits via POST /quick-ask.
func (s *Screen) CommitVoice(ctx context.Context, language string) (api.TenantQuickAskResponse, error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return api.TenantQuickAskResponse{}, context.Canceled
	}
	if s.snap.Beat == BeatConnectingMac {
		s.mu.Unlock()
		return api.TenantQuickAskResponse{}, ErrBusy
	}
	s.mu.Unlock()

	cleanupRec, recDone := s.stopCaptureOnly()
	cleanupRec()
	if recDone != nil {
		<-recDone
	}

	reqCtx, cancel := context.WithCancel(ctx)
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		cancel()
		return api.TenantQuickAskResponse{}, context.Canceled
	}
	if s.snap.Beat == BeatConnectingMac {
		s.mu.Unlock()
		cancel()
		return api.TenantQuickAskResponse{}, ErrBusy
	}
	samples := append([]float32(nil), s.recSamples...)
	sampleRate := s.recSampleRate
	if sampleRate <= 0 {
		sampleRate = voicecore.SampleRate
	}
	s.recSamples = nil
	s.snap.Recording = false
	s.snap.RecordingLevel = 0
	s.snap.RecordingDurationMs = 0
	if len(samples) == 0 {
		s.snap.Beat = BeatListening
		s.snap.ErrorCode = "EMPTY_AUDIO"
		s.snap.ErrorText = i18n.T("quicktalk.err.empty_audio")
		if s.open {
			s.armIdleTimerLocked()
		}
		s.mu.Unlock()
		cancel()
		s.notifyStore()
		return api.TenantQuickAskResponse{}, ErrEmptyRecording
	}
	s.cancelIdleTimerLocked()
	prevCancel := s.reqCancel
	s.reqGen++
	gen := s.reqGen
	s.reqCancel = cancel
	s.snap.Beat = BeatConnectingMac
	s.snap.ErrorCode = ""
	s.snap.ErrorText = ""
	s.snap.MacAsleep = false
	s.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
	defer func() {
		cancel()
		s.mu.Lock()
		if s.reqGen == gen {
			s.reqCancel = nil
		}
		s.mu.Unlock()
	}()
	s.notifyStore()

	wavBytes, err := voicecore.EncodeMonoWAV16(samples, sampleRate)
	if err != nil {
		s.failToListeningForGen(gen, "ENCODE_FAILED", i18n.T("quicktalk.err.request_failed"))
		return api.TenantQuickAskResponse{}, err
	}

	var cl *api.Client
	online := false
	if s.store != nil {
		cl = s.store.Client()
		online = s.store.Snapshot().Online
	}
	if cl == nil || !online {
		s.mu.Lock()
		if !s.closed && s.reqGen == gen {
			s.snap.Beat = BeatListening
			s.snap.MacAsleep = true
			s.snap.ErrorCode = "MAC_ASLEEP_VOICE"
			s.snap.ErrorText = i18n.T("quicktalk.mac_asleep_voice")
			if s.open {
				s.armIdleTimerLocked()
			}
		}
		s.mu.Unlock()
		s.notifyStore()
		return api.TenantQuickAskResponse{}, errors.New("quicktalk: desktop host asleep")
	}

	tr, err := cl.TranscribeCompanionAudio(reqCtx, api.CompanionAudioTranscribeRequest{
		AudioWAVBase64: base64.StdEncoding.EncodeToString(wavBytes),
		Language:       strings.TrimSpace(language),
		MimeType:       api.BriefingAudioFormatWAV,
	})
	if err != nil {
		if reqCtx.Err() != nil {
			return api.TenantQuickAskResponse{}, reqCtx.Err()
		}
		if api.IsHostUnreachableError(err) {
			s.mu.Lock()
			if !s.closed && s.reqGen == gen {
				s.snap.Beat = BeatListening
				s.snap.MacAsleep = true
				s.snap.ErrorCode = "MAC_ASLEEP_VOICE"
				s.snap.ErrorText = i18n.T("quicktalk.mac_asleep_voice")
				if s.open {
					s.armIdleTimerLocked()
				}
			}
			s.mu.Unlock()
			s.notifyStore()
			return api.TenantQuickAskResponse{}, err
		}
		s.failToListeningForGen(gen, "TRANSCRIBE_FAILED", i18n.T("quicktalk.err.request_failed"))
		return api.TenantQuickAskResponse{}, err
	}

	transcript := strings.TrimSpace(tr.Transcript)
	if transcript == "" {
		s.failToListeningForGen(gen, "EMPTY_TRANSCRIPT", i18n.T("quicktalk.err.empty_transcript"))
		return api.TenantQuickAskResponse{}, ErrEmptyTranscript
	}

	return s.submitTextWithGen(reqCtx, gen, transcript)
}

// SubmitText sends an utterance to POST /v0/tenants/{tenantId}/quick-ask, plays
// any returned reply WAV audio, or honestly persists the utterance to AppStore's
// offline outbox queue when the Mac host is asleep/unreachable.
func (s *Screen) SubmitText(ctx context.Context, utterance string) (api.TenantQuickAskResponse, error) {
	utt := strings.TrimSpace(utterance)
	if utt == "" {
		return api.TenantQuickAskResponse{}, errors.New("quicktalk: utterance is empty")
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return api.TenantQuickAskResponse{}, context.Canceled
	}
	if s.snap.Beat == BeatConnectingMac {
		s.mu.Unlock()
		return api.TenantQuickAskResponse{}, ErrBusy
	}
	reqCtx, cancel := context.WithCancel(ctx)
	prevCancel := s.reqCancel
	s.cancelIdleTimerLocked()
	s.reqGen++
	gen := s.reqGen
	s.reqCancel = cancel
	s.snap.Beat = BeatConnectingMac
	s.mu.Unlock()
	if prevCancel != nil {
		prevCancel()
	}
	defer func() {
		cancel()
		s.mu.Lock()
		if s.reqGen == gen {
			s.reqCancel = nil
		}
		s.mu.Unlock()
	}()

	cleanupRec, _ := s.stopCaptureOnly()
	cleanupPlay := s.stopPlaybackOnly()
	cleanupRec()
	cleanupPlay()

	return s.submitTextWithGen(reqCtx, gen, utt)
}

func (s *Screen) submitTextWithGen(reqCtx context.Context, gen uint64, utt string) (api.TenantQuickAskResponse, error) {
	s.mu.Lock()
	if s.closed || s.reqGen != gen {
		s.mu.Unlock()
		return api.TenantQuickAskResponse{}, context.Canceled
	}
	source := api.NormalizeQuickAskSource(s.snap.Source)
	s.snap.Beat = BeatConnectingMac
	s.snap.LastUtterance = utt
	s.snap.PrefilledFromLink = false
	s.prefillDraftPending = false
	s.prefillDraft = ""
	s.snap.ReplyText = ""
	s.snap.RoomID = ""
	s.snap.MessageID = ""
	s.snap.RunID = ""
	s.snap.FriendlyStatus = ""
	s.snap.MacAsleep = false
	s.snap.ErrorCode = ""
	s.snap.ErrorText = ""
	s.mu.Unlock()
	s.notifyStore()

	var (
		cl     *api.Client
		tid    string
		online bool
	)
	if s.store != nil {
		cl = s.store.Client()
		snap := s.store.Snapshot()
		tid = strings.TrimSpace(snap.TenantID)
		online = snap.Online
	}

	if cl == nil || tid == "" || !online {
		return s.queueOfflineAndShowMacAsleep(reqCtx, gen, utt, source)
	}

	includeAudio := !s.voiceCallActive()
	resp, err := cl.SubmitQuickAsk(reqCtx, tid, api.TenantQuickAskRequest{
		Utterance:    utt,
		Source:       source,
		IncludeAudio: includeAudio,
		TimeoutMs:    s.askTimeout,
	})
	if err != nil {
		if reqCtx.Err() != nil && errors.Is(err, context.Canceled) {
			return api.TenantQuickAskResponse{}, err
		}
		if api.IsHostUnreachableError(err) {
			return s.queueOfflineAndShowMacAsleep(context.Background(), gen, utt, source)
		}
		// Non-unreachable error: preserve typed draft and show calm localized error.
		s.mu.Lock()
		if s.reqGen == gen {
			s.snap.Beat = BeatListening
			s.snap.ErrorCode = "QUICK_ASK_FAILED"
			s.snap.ErrorText = i18n.T("quicktalk.err.request_failed")
			if s.open {
				s.armIdleTimerLocked()
			}
		}
		s.mu.Unlock()
		s.notifyStore()
		return api.TenantQuickAskResponse{}, err
	}

	// Submission succeeded: safe to clear typed draft.
	s.mu.Lock()
	if s.closed || s.reqGen != gen {
		s.mu.Unlock()
		return resp, nil
	}
	s.clearDraftPending = true
	s.snap.RoomID = strings.TrimSpace(resp.RoomID)
	s.snap.MessageID = strings.TrimSpace(resp.MessageID)
	s.snap.RunID = strings.TrimSpace(resp.RunID)
	s.snap.MacAsleep = false
	s.snap.ErrorCode = ""
	s.snap.ErrorText = ""

	if strings.EqualFold(strings.TrimSpace(resp.Status), api.QuickAskStatusQueued) {
		msg := strings.TrimSpace(resp.FriendlyStatusMessage)
		if msg == "" {
			msg = i18n.T("quicktalk.async_queued")
		}
		s.snap.Beat = BeatQueued
		s.snap.FriendlyStatus = msg
		if s.open {
			s.armIdleTimerLocked()
		}
		s.mu.Unlock()
		s.notifyStore()
		return resp, nil
	}

	s.snap.Beat = BeatSpeaking
	s.snap.ReplyText = strings.TrimSpace(resp.ReplyText)
	if s.snap.ReplyText == "" {
		s.snap.ReplyText = strings.TrimSpace(resp.FriendlyStatusMessage)
	}

	hasWAV := false
	var decodedWAV voicecore.WAVAudio
	if b64 := strings.TrimSpace(resp.ReplyAudioBase64); b64 != "" {
		if base64.StdEncoding.DecodedLen(len(b64)) <= 24<<20 {
			if raw, decErr := base64.StdEncoding.DecodeString(b64); decErr == nil {
				if wav, wavErr := voicecore.DecodeWAV(raw); wavErr == nil && len(wav.Samples) > 0 {
					decodedWAV = wav
					hasWAV = true
				}
			}
		}
	}
	if !hasWAV && s.open {
		s.armIdleTimerLocked()
	}
	s.mu.Unlock()
	s.notifyStore()

	if hasWAV {
		s.playReplyWAV(decodedWAV)
	}
	return resp, nil
}

func (s *Screen) queueOfflineAndShowMacAsleep(ctx context.Context, gen uint64, utterance, source string) (api.TenantQuickAskResponse, error) {
	queuedCount := 0
	var qErr error
	if s.store != nil {
		queuedCount, qErr = s.store.QueueQuickAsk(ctx, utterance, source)
	}
	s.mu.Lock()
	if s.closed || s.reqGen != gen {
		s.mu.Unlock()
		return api.TenantQuickAskResponse{}, qErr
	}
	if qErr != nil {
		// Failed to persist queue -> preserve draft and inform user cleanly.
		s.snap.Beat = BeatListening
		s.snap.ErrorCode = "QUEUE_FAILED"
		s.snap.ErrorText = i18n.T("quicktalk.err.request_failed")
		if s.open {
			s.armIdleTimerLocked()
		}
		s.mu.Unlock()
		s.notifyStore()
		return api.TenantQuickAskResponse{}, qErr
	}
	// Honestly persisted into AppStore outbox -> safe to clear draft!
	s.clearDraftPending = true
	s.snap.Beat = BeatQueued
	s.snap.MacAsleep = true
	s.snap.FriendlyStatus = i18n.T("quicktalk.mac_asleep")
	s.snap.PendingQueueCount = queuedCount
	s.snap.ErrorCode = ""
	s.snap.ErrorText = ""
	if s.open {
		s.armIdleTimerLocked()
	}
	s.mu.Unlock()
	s.notifyStore()
	return api.TenantQuickAskResponse{
		Status:                api.QuickAskStatusQueued,
		FriendlyStatusMessage: i18n.T("quicktalk.mac_asleep"),
	}, nil
}

func (s *Screen) failToListeningForGen(gen uint64, code, msg string) {
	s.mu.Lock()
	if s.closed || s.reqGen != gen {
		s.mu.Unlock()
		return
	}
	s.snap.Beat = BeatListening
	s.snap.ErrorCode = code
	s.snap.ErrorText = msg
	if s.open {
		s.armIdleTimerLocked()
	}
	s.mu.Unlock()
	s.notifyStore()
}

func (s *Screen) playReplyWAV(wav voicecore.WAVAudio) {
	cleanupPrev := s.stopPlaybackOnly()
	cleanupPrev()

	if s.voiceCallActive() {
		s.mu.Lock()
		s.snap.AudioPlaying = false
		if s.open {
			s.armIdleTimerLocked()
		}
		s.mu.Unlock()
		s.notifyStore()
		return
	}

	s.mu.Lock()
	if s.closed || !s.open {
		s.mu.Unlock()
		return
	}
	s.cancelIdleTimerLocked()
	s.playGen++
	gen := s.playGen
	playCtx, cancel := context.WithCancel(context.Background())
	s.playCancel = cancel
	s.snap.AudioPlaying = true
	s.playWG.Add(1)
	s.mu.Unlock()
	s.notifyStore()

	go func() {
		defer s.playWG.Done()
		pb, err := s.audio.OpenPlayback(playCtx, wav.SampleRate, wav.Channels)
		if err != nil {
			s.mu.Lock()
			if s.playGen == gen {
				s.snap.AudioPlaying = false
				if s.open {
					s.armIdleTimerLocked()
				}
			}
			s.mu.Unlock()
			s.notifyStore()
			return
		}

		s.mu.Lock()
		if s.closed || s.playGen != gen {
			s.mu.Unlock()
			_ = pb.Close()
			return
		}
		s.playback = pb
		s.mu.Unlock()

		defer func() {
			s.mu.Lock()
			if s.playback == pb {
				s.playback = nil
			}
			s.mu.Unlock()
			_ = pb.Close()
		}()

		chunkFrames := int(time.Duration(wav.SampleRate) * s.chunkDur / time.Second)
		if chunkFrames < 1 {
			chunkFrames = 1
		}
		stride := chunkFrames * wav.Channels
		ticker := time.NewTicker(s.chunkDur)
		defer ticker.Stop()

		completed := true
		for off := 0; off < len(wav.Samples); off += stride {
			end := off + stride
			if end > len(wav.Samples) {
				end = len(wav.Samples)
			}
			if err := pb.WriteSamples(wav.Samples[off:end], wav.SampleRate, wav.Channels); err != nil {
				completed = false
				break
			}
			if end >= len(wav.Samples) {
				break
			}
			select {
			case <-playCtx.Done():
				completed = false
				goto done
			case <-ticker.C:
			}
		}

	done:
		s.mu.Lock()
		if !s.closed && s.playGen == gen {
			s.snap.AudioPlaying = false
			if completed {
				s.snap.AudioPlayedCount++
			}
			if s.open {
				s.armIdleTimerLocked()
			}
		}
		s.mu.Unlock()
		s.notifyStore()
	}()
}

// FlushQueue triggers immediate delivery of persisted offline Quick-Talk items when online.
// DrainQuickAskOutbox already invokes AppStore's onQuickAskFlushed toast callback,
// so FlushQueue does not emit a duplicate toast here.
func (s *Screen) FlushQueue(ctx context.Context) (int, error) {
	if s.store == nil {
		return 0, nil
	}
	s.mu.Lock()
	if s.closed || s.flushing {
		s.mu.Unlock()
		return 0, nil
	}
	s.flushing = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.flushing = false
		s.mu.Unlock()
	}()
	sent, err := s.store.DrainQuickAskOutbox(ctx)
	s.notifyStore()
	return sent, err
}

func (s *Screen) armIdleTimerLocked() {
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
	if s.closed || !s.open || s.idleTimeout <= 0 {
		return
	}
	s.idleGen++
	gen := s.idleGen
	s.idleTimer = time.AfterFunc(s.idleTimeout, func() {
		s.mu.Lock()
		shouldDismiss := !s.closed && s.open && s.idleGen == gen &&
			!s.snap.Recording && !s.snap.AudioPlaying && s.snap.Beat != BeatConnectingMac
		s.mu.Unlock()
		if shouldDismiss {
			s.Dismiss()
		}
	})
}

func (s *Screen) cancelIdleTimerLocked() {
	s.idleGen++
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
}

func (s *Screen) stopCaptureOnly() (func(), chan struct{}) {
	s.mu.Lock()
	s.recGen++
	cancel := s.recCancel
	capRef := s.recCapture
	done := s.recDone
	s.recCancel = nil
	s.recCapture = nil
	s.recDone = nil
	s.mu.Unlock()
	return func() {
		if cancel != nil {
			cancel()
		}
		if capRef != nil {
			_ = capRef.Close()
		}
	}, done
}

func (s *Screen) stopPlaybackOnly() func() {
	s.mu.Lock()
	s.playGen++
	cancel := s.playCancel
	pb := s.playback
	s.playCancel = nil
	s.playback = nil
	s.mu.Unlock()
	return func() {
		if cancel != nil {
			cancel()
		}
		if pb != nil {
			_ = pb.Close()
		}
	}
}

func (s *Screen) stopRequestOnly() func() {
	s.mu.Lock()
	s.reqGen++
	cancel := s.reqCancel
	s.reqCancel = nil
	s.mu.Unlock()
	return func() {
		if cancel != nil {
			cancel()
		}
	}
}

func (s *Screen) stopAllHandles() (func(), func(), func()) {
	cleanupRec, _ := s.stopCaptureOnly()
	cleanupPlay := s.stopPlaybackOnly()
	cleanupReq := s.stopRequestOnly()
	return cleanupRec, cleanupPlay, cleanupReq
}

// ViewSheet renders Quick-Talk inside a modal mobile.Sheet, short-circuiting
// immediately on idle frames to keep Android cold launch blazing fast.
func (s *Screen) ViewSheet(c *ui.Context, snap state.Snapshot) {
	s.mu.Lock()
	prevSuspended := s.lastSuspended
	s.lastSuspended = snap.Suspended
	open := s.open
	wasOpen := s.wasOpen
	s.mu.Unlock()

	if snap.Suspended && !prevSuspended {
		s.SetSuspended(true)
	} else if !snap.Suspended && prevSuspended {
		s.SetSuspended(false)
	}

	// Cold-launch ANR guard: mount zero nodes when sheet is closed and idle.
	if !open && !wasOpen {
		s.sheetOpen = false
		return
	}

	s.sheetOpen = open
	mobile.Sheet(c, &s.sheetOpen, mobile.SheetOptions{
		Detents: []float32{0.92},
		Label:   i18n.T("quicktalk.sheet_a11y"),
	}, func() {
		s.ViewBody(c, snap)
	})
	sheetOpen := s.sheetOpen

	s.mu.Lock()
	programmaticallyClosed := open && !s.open
	switch {
	case programmaticallyClosed:
		s.sheetOpen = false
		s.wasOpen = false
		s.mu.Unlock()
	case wasOpen && !sheetOpen:
		s.mu.Unlock()
		s.Dismiss()
	default:
		s.open = sheetOpen
		s.wasOpen = sheetOpen
		s.mu.Unlock()
	}
}

// ViewBody renders the full 4-beat Quick-Talk Intercom surface (inside ViewSheet or standalone in tests).
func (s *Screen) ViewBody(c *ui.Context, appSnap state.Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)
	m := layout.Of(c)

	s.mu.Lock()
	if s.clearDraftPending {
		s.textDraft = ""
		s.clearDraftPending = false
	}
	if s.prefillDraftPending {
		s.textDraft = s.prefillDraft
		s.prefillDraft = ""
		s.prefillDraftPending = false
	}
	qs := s.snap
	s.mu.Unlock()
	qs.PendingQueueCount = appSnap.PendingQuickAsks

	dockBottomPad := float32(18)
	if safe := m.SafeBottom + 12; safe > dockBottomPad {
		dockBottomPad = safe
	}
	contentMaxW := m.SheetMaxWidth
	if m.Width >= 669 && contentMaxW == 0 {
		contentMaxW = m.ReadableMaxWidth
	}

	voiceBusy := s.voiceCallActive()

	ui.Column(c).FillWidth().Grow(1).Basis(0).Children(func() {
		ui.Scroll(c.Key("quicktalk_scroll")).FillWidth().Grow(1).Basis(0).Children(func() {
			layout.ReadableWrap(c, contentMaxW, func() {
				ui.Column(c).FillWidth().Padding(12, 16, 18, 16).Gap(12).Children(func() {
					s.viewHeader(c, qs)
					s.viewPendingQueueStrip(c, appSnap, qs.PendingQueueCount, m.Width)
					if voiceBusy && qs.ErrorCode != "VOICE_CALL_ACTIVE" {
						components.StatusBanner(c, components.ToneInfo, i18n.T("quicktalk.err.voice_call_active"), "", nil)
					}
					if qs.Beat == BeatListening && !qs.Recording && qs.PrefilledFromLink && strings.TrimSpace(s.textDraft) != "" {
						components.StatusBanner(c, components.ToneInfo, i18n.T("quicktalk.prefill_confirm_hint"), "", nil)
					}
					if qs.ErrorText != "" {
						components.StatusBanner(c, components.ToneWarning, qs.ErrorText, "", nil)
					}
					s.viewBeatBody(c, qs)
				})
			})
		})

		// Pinned bottom thumb dock so primary talk/send/stop/open-chat CTAs stay visible on 390x844.
		layout.ReadableWrap(c, contentMaxW, func() {
			ui.Column(c).FillWidth().Padding(10, 16, dockBottomPad, 16).Gap(8).
				Background(t.Surface).BorderWidth(0.5, 0, 0, 0).BorderColor(ex.Divider).Shrink(0).Children(func() {
				s.viewBottomDock(c, qs, voiceBusy, m.Width)
			})
		})
	})
}

func (s *Screen) viewHeader(c *ui.Context, qs Snapshot) {
	t := c.Theme()
	beatLbl, beatTone := beatBadge(qs)

	ui.Column(c).FillWidth().Gap(8).Children(func() {
		ui.Row(c).FillWidth().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
			ui.Column(c).Grow(1).Basis(0).Gap(2).Children(func() {
				ui.Text(c, i18n.T("quicktalk.title")).FontSize(20).FontWeight(700).LetterSpacing(-0.35).TextColor(t.Text).MaxLines(1)
				ui.Text(c, i18n.T("quicktalk.subtitle")).FontSize(12.5).LineHeight(1.32).TextColor(t.TextMuted).MaxLines(2)
			})
			closeBtn := components.CompactIconButton(c, i18n.T("common.close"), theme.IconClose, false)
			if closeBtn.Clicked() {
				components.HapticLight()
				s.Dismiss()
			}
		})
		ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Gap(6).Children(func() {
			components.StatusDotPill(c, beatLbl, beatTone)
		})
	})
}

func (s *Screen) viewPendingQueueStrip(c *ui.Context, appSnap state.Snapshot, pending int, viewportW float32) {
	if pending <= 0 {
		return
	}
	canFlush := appSnap.Online && appSnap.Phase == state.PhaseConnected && s.store != nil && s.store.Client() != nil
	msg := i18n.Tf("quicktalk.queued_count", map[string]any{"count": pending})
	if canFlush {
		onFlush := func() {
			components.HapticLight()
			s.launchAsync(func() {
				_, _ = s.FlushQueue(context.Background())
			})
		}
		if viewportW > 0 && viewportW < 360 {
			t := c.Theme()
			ex := theme.Extra(t)
			ui.Column(c).FillWidth().Background(ex.InfoTint).Radius(14).Padding(10, 12).Gap(8).
				Role(ui.RoleStatus).Label(msg).Children(func() {
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
					ui.Row(c).Size(24, 24).Radius(12).Background(ex.Info.Alpha(0.15)).
						AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
						theme.IconBox(c, 13, ex.Info, theme.IconShield)
					})
					ui.Text(c, msg).Grow(1).Basis(0).FontSize(13).LineHeight(1.35).TextColor(t.Text)
				})
				flushBtn := components.CompactSecondaryButton(c, i18n.T("quicktalk.btn.flush_queue"), theme.IconSend, false)
				flushBtn.FillWidth()
				if flushBtn.Clicked() {
					onFlush()
				}
			})
			return
		}
		components.StatusBanner(c, components.ToneInfo, msg, i18n.T("quicktalk.btn.flush_queue"), onFlush)
		return
	}
	components.StatusBanner(c, components.ToneWarning, msg, "", nil)
}

func (s *Screen) viewBeatBody(c *ui.Context, qs Snapshot) {
	t := c.Theme()
	ex := theme.Extra(t)

	if strings.TrimSpace(qs.LastUtterance) != "" && qs.Beat != BeatListening {
		ui.Column(c).FillWidth().Padding(10, 14).Radius(14).Background(ex.MutedBg).Gap(3).Children(func() {
			ui.Text(c, i18n.T("quicktalk.you_said")).FontSize(11).FontWeight(600).TextColor(t.TextMuted)
			ui.Text(c, qs.LastUtterance).FontSize(13.5).LineHeight(1.38).TextColor(t.Text)
		})
	}

	switch qs.Beat {
	case BeatConnectingMac:
		card := ui.Column(c).FillWidth().Padding(16, 16).Radius(18).Background(t.Surface).Gap(10)
		components.ApplyCardElevation(card, t)
		card.Children(func() {
			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(10).Children(func() {
				ui.Row(c).Size(38, 38).Radius(19).Background(ex.BrandTint).
					AlignItems(ui.Center).Justify(ui.Center).Shrink(0).Children(func() {
					theme.IconBox(c, 18, ex.BrandText, theme.IconMic)
				})
				ui.Text(c, i18n.T("quicktalk.connecting_body")).FontSize(14).LineHeight(1.4).TextColor(t.Text).Grow(1).Basis(0)
			})
			components.LoadingSkeleton(c, 1)
		})

	case BeatSpeaking:
		card := ui.Column(c).FillWidth().Padding(16, 16).Radius(18).Background(t.Surface).Gap(10)
		components.ApplyCardElevation(card, t)
		card.Children(func() {
			ui.Row(c).FillWidth().Wrap().AlignItems(ui.Center).Justify(ui.SpaceBetween).Gap(8).Children(func() {
				ui.Row(c).AlignItems(ui.Center).Gap(8).Children(func() {
					components.AvatarBadge(c, i18n.T("quicktalk.reply_label"), 26)
					ui.Text(c, i18n.T("quicktalk.reply_label")).FontSize(13.5).FontWeight(600).TextColor(t.Text)
				})
				if qs.AudioPlaying {
					components.StatusDotPill(c, i18n.T("quicktalk.beat.speaking"), components.ToneSuccess)
				}
			})
			if qs.ReplyText != "" {
				ui.Text(c, qs.ReplyText).FontSize(15).LineHeight(1.48).TextColor(t.Text)
			}
		})

	case BeatQueued:
		msg := qs.FriendlyStatus
		if strings.TrimSpace(msg) == "" {
			if qs.MacAsleep {
				msg = i18n.T("quicktalk.mac_asleep")
			} else {
				msg = i18n.T("quicktalk.async_queued")
			}
		}
		tone := components.ToneInfo
		if qs.MacAsleep {
			tone = components.ToneWarning
		}
		components.StatusBanner(c, tone, msg, "", nil)

	default:
		// BeatListening
		card := ui.Column(c).FillWidth().Padding(16, 16).Radius(18).Background(t.Surface).Gap(12)
		components.ApplyCardElevation(card, t)
		card.Children(func() {
			prompt := i18n.T("quicktalk.listening_prompt")
			if qs.Recording {
				prompt = i18n.T("quicktalk.recording_hint")
			}
			ui.Text(c, prompt).FontSize(14).LineHeight(1.42).TextColor(t.Text)

			if qs.Recording {
				lvl := qs.RecordingLevel
				if lvl < 0.08 {
					lvl = 0.08
				}
				if lvl > 1 {
					lvl = 1
				}
				trackBg := ex.MutedBg
				if t.Dark {
					trackBg = t.Border
				}
				fillCol := ex.Brand
				ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(10).Children(func() {
					ui.Box(c).Grow(1).Basis(0).Height(10).Radius(5).
						Role(ui.RoleStatus).Label(i18n.T("quicktalk.meter_a11y")).
						Draw(func(p *ui.Painter, r ui.Rect) {
							p.Fill(r, trackBg, 5)
							fw := r.W * lvl
							if fw < 10 {
								fw = 10
							}
							if fw > r.W {
								fw = r.W
							}
							p.Fill(ui.Rect{X: r.X, Y: r.Y, W: fw, H: r.H}, fillCol, 5)
						})
					ui.Text(c, formatRecordClock(qs.RecordingDurationMs)).Font("monospace").FontSize(12).FontWeight(600).TextColor(t.TextMuted).NoWrap()
				})
			}
		})
	}
}

func (s *Screen) viewBottomDock(c *ui.Context, qs Snapshot, voiceBusy bool, viewportW float32) {
	compact := viewportW > 0 && viewportW < 340
	switch qs.Beat {
	case BeatConnectingMac:
		ui.Row(c).FillWidth().Gap(8).Children(func() {
			busyBtn := components.PrimaryTouchButton(c, i18n.T("quicktalk.beat.connecting"), true)
			busyBtn.Grow(1).Basis(0).MinHeight(primaryTalkButtonMinHeight)
			cancelBtn := components.SecondaryTouchButton(c, i18n.T("common.cancel"), false)
			cancelBtn.MinHeight(primaryTalkButtonMinHeight).Shrink(0)
			if cancelBtn.Clicked() {
				components.HapticLight()
				s.ResetForSpeakingAgain()
			}
		})

	case BeatSpeaking:
		ui.Row(c).FillWidth().Gap(8).Children(func() {
			if qs.AudioPlaying {
				stopBtn := components.DangerTouchButton(c, i18n.T("quicktalk.btn.stop_audio"), false)
				stopBtn.Grow(1).Basis(0).MinHeight(primaryTalkButtonMinHeight)
				if compact {
					stopBtn.Padding(10, 12)
				}
				if stopBtn.Clicked() {
					components.HapticLight()
					s.StopAudio()
				}
			} else {
				againBtn := components.PrimaryTouchButton(c, i18n.T("quicktalk.btn.ask_again"), false)
				againBtn.Grow(1).Basis(0).MinHeight(primaryTalkButtonMinHeight)
				if compact {
					againBtn.Padding(10, 12)
				}
				if againBtn.Clicked() {
					components.HapticLight()
					s.ResetForSpeakingAgain()
				}
			}
			if qs.RoomID != "" && s.onOpenRoom != nil {
				chatBtn := components.SecondaryTouchButton(c, i18n.T("quicktalk.btn.open_chat"), false)
				chatBtn.Grow(1).Basis(0).MinHeight(primaryTalkButtonMinHeight)
				if compact {
					chatBtn.Padding(10, 12)
				}
				if chatBtn.Clicked() {
					components.HapticLight()
					roomID := qs.RoomID
					s.Dismiss()
					s.onOpenRoom(roomID)
				}
			}
		})

	case BeatQueued:
		ui.Row(c).FillWidth().Gap(8).Children(func() {
			againBtn := components.PrimaryTouchButton(c, i18n.T("quicktalk.btn.ask_again"), false)
			againBtn.Grow(1).Basis(0).MinHeight(primaryTalkButtonMinHeight)
			if compact {
				againBtn.Padding(10, 12)
			}
			if againBtn.Clicked() {
				components.HapticLight()
				s.ResetForSpeakingAgain()
			}
			if qs.RoomID != "" && s.onOpenRoom != nil {
				chatBtn := components.SecondaryTouchButton(c, i18n.T("quicktalk.btn.open_chat"), false)
				chatBtn.Grow(1).Basis(0).MinHeight(primaryTalkButtonMinHeight)
				if compact {
					chatBtn.Padding(10, 12)
				}
				if chatBtn.Clicked() {
					components.HapticLight()
					roomID := qs.RoomID
					s.Dismiss()
					s.onOpenRoom(roomID)
				}
			}
		})

	default:
		// BeatListening
		if qs.Recording {
			ui.Row(c).FillWidth().Gap(8).Children(func() {
				sendVoiceBtn := components.PrimaryTouchButton(c, i18n.T("quicktalk.btn.stop_send"), false)
				sendVoiceBtn.Grow(1).Basis(0).MinHeight(primaryTalkButtonMinHeight)
				if sendVoiceBtn.Clicked() {
					components.HapticSuccess()
					lang := i18n.ActiveLocale()
					s.launchAction(func() {
						_, _ = s.CommitVoice(context.Background(), lang)
					})
				}
				cancelBtn := components.SecondaryTouchButton(c, i18n.T("common.cancel"), false)
				cancelBtn.MinHeight(primaryTalkButtonMinHeight).Shrink(0)
				if cancelBtn.Clicked() {
					components.HapticLight()
					s.CancelListening()
				}
			})
			return
		}

		ui.Column(c).FillWidth().Gap(8).Children(func() {
			micBtn := components.PrimaryTouchButton(c, i18n.T("quicktalk.btn.start_listen"), voiceBusy)
			micBtn.FillWidth().MinHeight(primaryTalkButtonMinHeight)
			if micBtn.Clicked() && !voiceBusy {
				components.HapticLight()
				s.launchAction(func() {
					_ = s.StartListening(context.Background())
				})
			}

			ui.Row(c).FillWidth().AlignItems(ui.Center).Gap(8).Children(func() {
				ui.TextInput(c.Key("quicktalk_text_in"), &s.textDraft).Grow(1).Basis(0).MinHeight(theme.TouchTarget).
					Placeholder(i18n.T("quicktalk.input_placeholder")).
					Label(i18n.T("quicktalk.input_a11y"))
				canSend := strings.TrimSpace(s.textDraft) != ""
				sendBtn := components.SecondaryTouchButton(c, i18n.T("quicktalk.btn.send_text"), !canSend)
				sendBtn.MinHeight(theme.TouchTarget).Shrink(0)
				if sendBtn.Clicked() && canSend {
					components.HapticLight()
					utt := strings.TrimSpace(s.textDraft)
					s.launchAction(func() {
						_, _ = s.SubmitText(context.Background(), utt)
					})
				}
			})
		})
	}
}

func beatBadge(qs Snapshot) (string, components.Tone) {
	switch qs.Beat {
	case BeatConnectingMac:
		return i18n.T("quicktalk.beat.connecting"), components.ToneInfo
	case BeatSpeaking:
		return i18n.T("quicktalk.beat.speaking"), components.ToneSuccess
	case BeatQueued:
		return i18n.T("quicktalk.beat.queued"), components.ToneWarning
	default:
		if qs.Recording {
			return i18n.T("quicktalk.beat.listening"), components.ToneBrand
		}
		return i18n.T("quicktalk.beat.ready"), components.ToneNeutral
	}
}

func computeRMS(samples []float32) float32 {
	if len(samples) == 0 {
		return 0
	}
	var sum float64
	for _, s := range samples {
		v := float64(s)
		sum += v * v
	}
	rms := math.Sqrt(sum / float64(len(samples)))
	// Scale voice amplitude gently for visible UI feedback.
	scaled := rms * 3.5
	if scaled > 1 {
		scaled = 1
	}
	return float32(scaled)
}

func formatRecordClock(ms int64) string {
	if ms < 0 {
		ms = 0
	}
	totalSec := ms / 1000
	min := totalSec / 60
	sec := totalSec % 60
	return fmt.Sprintf("%02d:%02d", min, sec)
}
