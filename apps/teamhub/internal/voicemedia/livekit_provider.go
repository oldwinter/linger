package voicemedia

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type LiveKitConfig struct {
	APIURL          string
	PublicURL       string
	APIKey          string
	APISecret       string
	CredentialTTL   time.Duration
	SegmentDuration uint32
	StartTimeout    time.Duration
	StopTimeout     time.Duration
}

// LiveKitProvider owns the LiveKit Room, the Voice Runtime dispatch, and the
// recording directive. Voice Runtime records Capture media itself: TeamHub
// names the epoch to record in the Room metadata and observes the recorder
// reports it stores through the Voice Runtime API.
type LiveKitProvider struct {
	cfg    LiveKitConfig
	epochs recordingEpochs
	client *liveKitTwirpClient
	now    func() time.Time
	poll   time.Duration
}

const voiceRuntimeAgentName = "linger-voice-runtime"

// voiceRecorderAgentName is the separate Voice Runtime worker that records
// Capture media, so recording never shares an ASR job process.
const voiceRecorderAgentName = "linger-voice-recorder"

const (
	liveKitDefaultRPCTimeout   = 15 * time.Second
	defaultLiveKitPollInterval = 200 * time.Millisecond
)

// recordingEpochs reads the recorder reports Voice Runtime stores for an epoch.
type recordingEpochs interface {
	GetVoiceMediaEpochByStagingPrefix(context.Context, string) (store.VoiceMediaEpoch, error)
}

func NewLiveKitProvider(cfg LiveKitConfig, pool *pgxpool.Pool) (*LiveKitProvider, error) {
	if err := validateLiveKitConfig(&cfg); err != nil {
		return nil, err
	}
	return &LiveKitProvider{
		cfg:    cfg,
		epochs: store.New(pool),
		client: newLiveKitTwirpClient(cfg.APIURL, cfg.APIKey, cfg.APISecret),
		now:    time.Now, poll: 200 * time.Millisecond,
	}, nil
}

func validateLiveKitConfig(cfg *LiveKitConfig) error {
	for name, value := range map[string]string{
		"API URL": cfg.APIURL, "public URL": cfg.PublicURL, "API key": cfg.APIKey, "API secret": cfg.APISecret,
	} {
		if strings.TrimSpace(value) == "" {
			return fmt.Errorf("LiveKit %s is required", name)
		}
	}
	cfg.APIURL = strings.TrimSpace(cfg.APIURL)
	cfg.PublicURL = strings.TrimSpace(cfg.PublicURL)
	for _, raw := range []string{cfg.APIURL, cfg.PublicURL} {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Host == "" {
			return errors.New("LiveKit URLs must be absolute")
		}
		switch strings.ToLower(parsed.Scheme) {
		case "http", "https", "ws", "wss":
		default:
			return errors.New("LiveKit URLs must use http, https, ws, or wss scheme")
		}
	}
	if cfg.CredentialTTL <= 0 {
		cfg.CredentialTTL = 10 * time.Minute
	}
	if cfg.SegmentDuration == 0 {
		cfg.SegmentDuration = 2
	}
	if cfg.StartTimeout <= 0 {
		cfg.StartTimeout = 15 * time.Second
	}
	if cfg.StopTimeout <= 0 {
		cfg.StopTimeout = 30 * time.Second
	}
	return nil
}

// EnsureSession creates the LiveKit Room when required, verifies publisher
// presence when requested, and maintains the expected Voice Runtime dispatches.
func (p *LiveKitProvider) EnsureSession(ctx context.Context, session providerSession) error {
	ctx, cancel := context.WithTimeout(ctx, liveKitDefaultRPCTimeout)
	defer cancel()
	if !session.RequirePublisher {
		if _, err := p.client.CreateRoom(ctx, &liveKitCreateRoomRequest{
			Name: session.RoomName, EmptyTimeout: 300, DepartureTimeout: 10, MaxParticipants: 8,
		}); err != nil {
			return err
		}
	}
	participants, err := p.client.ListParticipants(ctx, &liveKitListParticipantsRequest{Room: session.RoomName})
	if session.RequirePublisher && isLiveKitNotFound(err) {
		return errPublisherAbsent
	}
	if err != nil {
		return err
	}
	var participantList []*liveKitParticipantInfo
	if participants != nil {
		participantList = participants.Participants
	}
	participantIdentities := make(map[string]struct{}, len(participantList))
	for _, participant := range participantList {
		if participant != nil && participant.Identity != "" && participant.State == liveKitParticipantStateActive {
			participantIdentities[participant.Identity] = struct{}{}
		}
	}
	if session.RequirePublisher {
		if _, present := participantIdentities[session.ParticipantIdentity]; !present {
			return errPublisherAbsent
		}
	}
	dispatches, err := p.client.ListDispatch(ctx, &liveKitListAgentDispatchRequest{Room: session.RoomName})
	if err != nil {
		return err
	}
	var dispatchList []*liveKitAgentDispatch
	if dispatches != nil {
		dispatchList = dispatches.AgentDispatches
	}
	metadata := voiceRuntimeDispatchMetadata(session.CreatedAt, session.Purpose, session.SpeechConfig)
	agentName, err := voiceDispatchAgent(session.Purpose, session.SpeechConfig)
	if err != nil {
		return err
	}
	if err = p.ensureAgentDispatch(ctx, session.RoomName, agentName, dispatchList, metadata, participantIdentities, session.LastInputStartedAt); err != nil {
		return err
	}
	if session.Purpose != "" && session.Purpose != PurposeHardwareControl {
		return nil
	}
	// Only hardware Captures are recorded. The recorder consumes no ASR input,
	// so it keeps the initial join grace rather than the ASR input evidence.
	return p.ensureAgentDispatch(ctx, session.RoomName, voiceRecorderAgentName, dispatchList, metadata, participantIdentities, time.Time{})
}

// Older Live workers default unknown engines to Grok. Give GPT-Live its
// own dispatch target so a rolling upgrade cannot route audio to xAI.
func voiceDispatchAgent(purpose string, speech json.RawMessage) (string, error) {
	if purpose != PurposeChatLive {
		return voiceRuntimeAgentName, nil
	}
	var config SpeechDispatchConfig
	if len(speech) != 0 {
		if err := json.Unmarshal(speech, &config); err != nil {
			return "", fmt.Errorf("decode Live dispatch config: %w", err)
		}
	}
	switch config.LiveEngine {
	case "", LiveEngineXAI, LiveEngineCascaded:
		return "linger-live-runtime", nil
	case LiveEngineOpenAI:
		return "linger-openai-live-runtime", nil
	default:
		return "", errors.New("unknown Live dispatch engine")
	}
}

func (p *LiveKitProvider) ensureAgentDispatch(
	ctx context.Context,
	roomName, agent string,
	dispatches []*liveKitAgentDispatch,
	metadata string,
	participantIdentities map[string]struct{},
	lastInputStartedAt time.Time,
) error {
	if hasVoiceRuntimeDispatch(agent, dispatches, metadata, participantIdentities, lastInputStartedAt) {
		return nil
	}
	for _, dispatchID := range staleVoiceRuntimeDispatches(agent, dispatches, metadata, participantIdentities, lastInputStartedAt) {
		_, deleteErr := p.client.DeleteDispatch(ctx, &liveKitDeleteAgentDispatchRequest{
			DispatchID: dispatchID,
			Room:       roomName,
		})
		if deleteErr != nil && !isLiveKitNotFound(deleteErr) {
			return deleteErr
		}
	}
	_, err := p.client.CreateDispatch(ctx, &liveKitCreateAgentDispatchRequest{
		Room: roomName, AgentName: agent, Metadata: metadata,
	})
	return err
}

func voiceRuntimeDispatchMetadata(createdAt time.Time, purpose string, speechConfig json.RawMessage) string {
	if purpose == "" {
		purpose = PurposeHardwareControl
	}
	encoded, _ := json.Marshal(struct {
		VoiceSessionCreatedAt string          `json:"voice_session_created_at"`
		VoicePurpose          string          `json:"voice_purpose"`
		Speech                json.RawMessage `json:"speech,omitempty"`
	}{VoiceSessionCreatedAt: createdAt.UTC().Format(time.RFC3339Nano), VoicePurpose: purpose, Speech: speechConfig})
	return string(encoded)
}

// CommitDictationTurn sends a reliable dictation commit control packet to the
// Voice Runtime agent in the session's LiveKit Room.
func (p *LiveKitProvider) CommitDictationTurn(ctx context.Context, session providerSession, requestID string) error {
	if session.Purpose != PurposeChatDictation {
		return ErrCaptureConflict
	}
	ctx, cancel := context.WithTimeout(ctx, liveKitDefaultRPCTimeout)
	defer cancel()
	data, err := json.Marshal(httpapi.VoiceDictationCommitRequest{RequestId: requestID})
	if err != nil {
		return err
	}
	topic := "linger.voice.dictation.commit"
	return p.client.SendData(ctx, &liveKitSendDataRequest{
		Room: session.RoomName, Data: data, Kind: liveKitDataPacketReliable, Topic: &topic,
	})
}

type publisherPhoneIDKey struct{}

// WithPublisherPhoneID binds a Paired Phone ID into the context so publisher
// LiveKit grants issued for a phone carry that device identity to the Voice
// Bridge.
func WithPublisherPhoneID(ctx context.Context, phoneID string) context.Context {
	if phoneID == "" {
		return ctx
	}
	return context.WithValue(ctx, publisherPhoneIDKey{}, phoneID)
}

func publisherPhoneID(ctx context.Context) string {
	id, _ := ctx.Value(publisherPhoneIDKey{}).(string)
	return id
}

func (p *LiveKitProvider) IssuePublisherGrant(
	ctx context.Context,
	session providerSession,
	generation int64,
) (PublisherGrant, error) {
	// Live and interactive Voice Mode dictation subscribe to the runtime's reply
	// audio track and exchange control packets over the room's data channel;
	// hardware_control recording sessions remain strictly publish-only.
	interactive := session.Purpose == PurposeChatLive || session.Purpose == PurposeChatDictation
	canPublish, canSubscribe, canPublishData := true, interactive, interactive
	grant := &liveKitVideoGrant{
		RoomJoin: true, Room: session.RoomName,
		CanPublish: &canPublish, CanSubscribe: &canSubscribe, CanPublishData: &canPublishData,
		CanPublishSources: []string{"microphone"},
	}
	attributes := map[string]string{
		"linger.voice_generation": strconv.FormatInt(generation, 10),
		"linger.voice_purpose":    session.Purpose,
	}
	if phoneID := publisherPhoneID(ctx); phoneID != "" {
		attributes["linger.voice_phone_id"] = phoneID
	}
	issuedAt := p.now()
	token, err := signLiveKitJWT(p.cfg.APIKey, p.cfg.APISecret, issuedAt, p.cfg.CredentialTTL, liveKitTokenClaims{
		Identity:   session.ParticipantIdentity,
		Attributes: attributes,
		Video:      grant,
	})
	if err != nil {
		return PublisherGrant{}, err
	}
	return PublisherGrant{
		Endpoint: p.cfg.PublicURL, Credential: token,
		ExpiresAt: issuedAt.Add(p.cfg.CredentialTTL), Generation: generation,
	}, nil
}

// RuntimeInputStatus reads live readiness and ASR failure attributes from the
// active Voice Runtime agent participant for one publisher generation.
func (p *LiveKitProvider) RuntimeInputStatus(ctx context.Context, session providerSession, generation int64) (RuntimeInputStatus, error) {
	if generation <= 0 {
		return RuntimeInputStatus{}, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	participants, err := p.client.ListParticipants(ctx, &liveKitListParticipantsRequest{Room: session.RoomName})
	if isLiveKitNotFound(err) {
		return RuntimeInputStatus{}, nil
	}
	if err != nil {
		return RuntimeInputStatus{}, err
	}
	if participants == nil {
		return RuntimeInputStatus{}, nil
	}
	generationStr := strconv.FormatInt(generation, 10)
	publisherTracks := make(map[string]bool)
	for _, participant := range participants.Participants {
		if participant == nil || participant.State != liveKitParticipantStateActive || participant.Identity != session.ParticipantIdentity ||
			participant.Attributes["linger.voice_generation"] != generationStr {
			continue
		}
		for _, track := range participant.Tracks {
			if track != nil && track.Sid != "" && track.Source == liveKitTrackSourceMicrophone {
				publisherTracks[track.Sid] = true
			}
		}
	}
	var failureCode string
	var failureTerminal bool
	for _, participant := range participants.Participants {
		if participant == nil || participant.State != liveKitParticipantStateActive || participant.Kind != liveKitParticipantKindAgent {
			continue
		}
		if len(publisherTracks) > 0 {
			readyAt, timestampErr := strconv.ParseInt(participant.Attributes["linger.voice_ready_at"], 10, 64)
			age := p.now().Sub(time.UnixMilli(readyAt))
			if timestampErr == nil && readyAt > 0 && age >= -time.Second && age < 5*time.Second {
				ready, readyErr := strconv.ParseInt(participant.Attributes["linger.voice_ready_generation"], 10, 64)
				if readyErr == nil && ready == generation && publisherTracks[participant.Attributes["linger.voice_ready_track"]] {
					return RuntimeInputStatus{InputReadyGeneration: ready}, nil
				}
			}
		}
		if code, terminal := agentAsrFailure(participant.Attributes, generationStr); code != "" {
			if failureCode == "" || (terminal && !failureTerminal) {
				failureCode = code
				failureTerminal = terminal
			}
		}
	}
	return RuntimeInputStatus{
		RuntimeFailureCode:     failureCode,
		RuntimeFailureTerminal: failureTerminal,
	}, nil
}

func agentAsrFailure(attributes map[string]string, generationStr string) (string, bool) {
	if code := strings.TrimSpace(attributes["linger.voice_asr_failure_code"]); code != "" &&
		attributes["linger.voice_asr_failure_generation"] == generationStr {
		if len(code) > 128 {
			code = code[:128]
		}
		return code, attributes["linger.voice_asr_failure_terminal"] == "true"
	}
	if code := strings.TrimSpace(attributes["linger.voice_dictation_failure_code"]); code != "" &&
		attributes["linger.voice_dictation_failure_generation"] == generationStr {
		if len(code) > 128 {
			code = code[:128]
		}
		return code, true
	}
	return "", false
}

// RevokePublisher deletes the session's LiveKit Room, ignoring not-found
// responses when the room has already been removed.
func (p *LiveKitProvider) RevokePublisher(ctx context.Context, session providerSession) error {
	ctx, cancel := context.WithTimeout(ctx, liveKitDefaultRPCTimeout)
	defer cancel()
	err := p.client.DeleteRoom(ctx, &liveKitDeleteRoomRequest{
		Room: session.RoomName,
	})
	if isLiveKitNotFound(err) {
		return nil
	}
	return err
}

// DisconnectPublisher removes only the human publisher from the LiveKit Room so
// recorder and ASR workers can finish draining after Stop without deleting the
// Room prematurely.
func (p *LiveKitProvider) DisconnectPublisher(ctx context.Context, session providerSession) error {
	ctx, cancel := context.WithTimeout(ctx, liveKitDefaultRPCTimeout)
	defer cancel()
	err := p.client.RemoveParticipant(ctx, &liveKitRemoveParticipantRequest{
		Room:     session.RoomName,
		Identity: session.ParticipantIdentity,
	})
	if isLiveKitNotFound(err) {
		return nil
	}
	return err
}

func hasVoiceRuntimeDispatch(
	agent string,
	dispatches []*liveKitAgentDispatch,
	metadata string,
	participantIdentities map[string]struct{},
	lastInputStartedAt time.Time,
) bool {
	for _, dispatch := range dispatches {
		if activeVoiceRuntimeDispatch(agent, dispatch, metadata, participantIdentities, lastInputStartedAt) {
			return true
		}
	}
	return false
}

func activeVoiceRuntimeDispatch(
	agent string,
	dispatch *liveKitAgentDispatch,
	metadata string,
	participantIdentities map[string]struct{},
	lastInputStartedAt time.Time,
) bool {
	if dispatch == nil || dispatch.AgentName != agent || dispatch.Metadata != metadata {
		return false
	}
	state := dispatch.State
	if state == nil || len(state.Jobs) == 0 {
		return dispatchAwaitingAssignment(state, unassignedDispatchGrace)
	}
	for _, job := range state.Jobs {
		if job == nil || job.State == nil || job.State.Status == liveKitJobStatusPending {
			if dispatchAwaitingAssignment(state, time.Minute) {
				return true
			}
			continue
		}
		if job.State.Status == liveKitJobStatusRunning {
			if job.State.ParticipantIdentity == "" {
				if dispatchAwaitingAssignment(state, time.Minute) {
					return true
				}
				continue
			}
			if _, ok := participantIdentities[job.State.ParticipantIdentity]; ok {
				return true
			}
			// A job that already consumed input is no longer eligible for initial join grace.
			startedAt := time.Unix(0, job.State.StartedAt)
			age := time.Since(startedAt)
			joined := !lastInputStartedAt.IsZero() && !lastInputStartedAt.Before(startedAt)
			if !joined && job.State.StartedAt > 0 && age >= -5*time.Second && age < time.Minute {
				return true
			}
		}
	}
	return false
}

// unassignedDispatchGrace bounds how long a dispatch may hold no job at all.
// LiveKit appends a job once a registered worker accepts it, which takes at
// most its 10 s assignment timeout. A job-less dispatch older than that was
// dropped because no worker was available, and a worker that registers later
// is not offered it, so the reconcile loop recreates it. Keeping this short
// lets a restarted worker get the job back within seconds of registering.
const unassignedDispatchGrace = 15 * time.Second

// dispatchAwaitingAssignment reports whether a dispatch without a joined job
// is still young enough to keep waiting for a worker.
func dispatchAwaitingAssignment(state *liveKitAgentDispatchState, grace time.Duration) bool {
	if state == nil || state.CreatedAt <= 0 {
		return false
	}
	age := time.Since(time.Unix(0, state.CreatedAt))
	return age >= -5*time.Second && age < grace
}

func staleVoiceRuntimeDispatches(
	agent string,
	dispatches []*liveKitAgentDispatch,
	metadata string,
	participantIdentities map[string]struct{},
	lastInputStartedAt time.Time,
) []string {
	stale := make([]string, 0, len(dispatches))
	for _, dispatch := range dispatches {
		if dispatch != nil && dispatch.AgentName == agent &&
			!activeVoiceRuntimeDispatch(agent, dispatch, metadata, participantIdentities, lastInputStartedAt) && dispatch.ID != "" {
			stale = append(stale, dispatch.ID)
		}
	}
	return stale
}

// recordingDirective is the Room metadata Voice Runtime follows: while it names
// an epoch, the runtime records that epoch's staging prefix. TeamHub is the
// only metadata writer.
type recordingDirective struct {
	Recording *recordingDirectiveEpoch `json:"recording,omitempty"`
}

type recordingDirectiveEpoch struct {
	StagingPrefix  string `json:"staging_prefix"`
	SegmentSeconds uint32 `json:"segment_seconds"`
}

// StartCapture writes the recording directive to Room metadata and waits for
// the recorder worker to report an active epoch within StartTimeout.
func (p *LiveKitProvider) StartCapture(ctx context.Context, capture providerCapture) (providerObservation, error) {
	started := time.Now()
	startCtx, cancel := context.WithTimeout(ctx, p.cfg.StartTimeout)
	defer cancel()
	if err := p.setRecordingDirective(startCtx, capture.RoomName, &recordingDirectiveEpoch{
		StagingPrefix: capture.StagingPrefix, SegmentSeconds: p.cfg.SegmentDuration,
	}); err != nil {
		slog.WarnContext(ctx, "voice recording start failed", "phase", "directive", "error_code", providerFailureCode(err), "capture_session_id", capture.CaptureSessionID)
		return providerObservation{}, err
	}
	observation, err := p.waitForRecorderStart(startCtx, capture)
	if err != nil {
		slog.WarnContext(ctx, "voice recording start failed", "phase", "activation", "error_code", providerFailureCode(err), "capture_session_id", capture.CaptureSessionID, "elapsed_ms", time.Since(started).Milliseconds())
	}
	return observation, err
}

func providerFailureCode(err error) string {
	var rpcError *liveKitTwirpError
	if errors.As(err, &rpcError) {
		return rpcError.Code
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return twirpCodeDeadlineExceeded
	}
	if errors.Is(err, context.Canceled) {
		return twirpCodeCanceled
	}
	return "provider_failed"
}

func (p *LiveKitProvider) ObserveCapture(ctx context.Context, capture providerCapture) (providerObservation, error) {
	epoch, err := p.epochs.GetVoiceMediaEpochByStagingPrefix(ctx, capture.StagingPrefix)
	if errors.Is(err, pgx.ErrNoRows) {
		return providerObservation{State: "unknown", Missing: true}, nil
	}
	if err != nil {
		return providerObservation{}, err
	}
	return observationFromRecorder(epoch, p.now()), nil
}

// StopCapture withdraws the directive. The recorder seals its playlist and
// reports available; the next reconciliation observes that.
func (p *LiveKitProvider) StopCapture(ctx context.Context, capture providerCapture) (providerObservation, error) {
	requestCtx, cancel := context.WithTimeout(ctx, p.cfg.StopTimeout)
	defer cancel()
	current, err := p.recordingDirective(requestCtx, capture.RoomName)
	if err != nil && !isLiveKitNotFound(err) {
		return providerObservation{}, err
	}
	// A recovery epoch may already own the directive; never clear its recording.
	if err == nil && current.Recording != nil && current.Recording.StagingPrefix == capture.StagingPrefix {
		if err = p.setRecordingDirective(requestCtx, capture.RoomName, nil); err != nil {
			return providerObservation{}, err
		}
	}
	observation, err := p.ObserveCapture(requestCtx, capture)
	if err != nil {
		return providerObservation{}, err
	}
	if observation.State == "active" {
		observation.State = "sealing"
	}
	return observation, nil
}

func (p *LiveKitProvider) recordingDirective(ctx context.Context, roomName string) (recordingDirective, error) {
	response, err := p.client.ListRooms(ctx, &liveKitListRoomsRequest{Names: []string{roomName}})
	if err != nil {
		return recordingDirective{}, err
	}
	if response == nil || len(response.Rooms) == 0 || response.Rooms[0] == nil {
		return recordingDirective{}, newLiveKitTwirpError(twirpCodeNotFound, "room does not exist")
	}
	var directive recordingDirective
	if raw := response.Rooms[0].Metadata; raw != "" {
		if err := json.Unmarshal([]byte(raw), &directive); err != nil {
			return recordingDirective{}, fmt.Errorf("voice Room metadata is invalid: %w", err)
		}
	}
	return directive, nil
}

func (p *LiveKitProvider) setRecordingDirective(ctx context.Context, roomName string, epoch *recordingDirectiveEpoch) error {
	encoded, err := json.Marshal(recordingDirective{Recording: epoch})
	if err != nil {
		return err
	}
	_, err = p.client.UpdateRoomMetadata(ctx, &liveKitUpdateRoomMetadataRequest{Room: roomName, Metadata: string(encoded)})
	return err
}

func (p *LiveKitProvider) waitForRecorderStart(ctx context.Context, capture providerCapture) (providerObservation, error) {
	deadlineCtx, cancel := context.WithTimeout(ctx, p.cfg.StartTimeout)
	defer cancel()
	poll := p.poll
	if poll <= 0 {
		poll = defaultLiveKitPollInterval
	}
	timer := time.NewTimer(poll)
	defer timer.Stop()
	last := providerObservation{State: "unknown", Missing: true}
	for {
		observation, err := p.ObserveCapture(deadlineCtx, capture)
		if err != nil {
			return last, err
		}
		last = observation
		if observation.State == "active" && !observation.StartedAt.IsZero() {
			return observation, nil
		}
		if observation.State == "failed" {
			return observation, errors.New("voice recorder failed")
		}
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
		timer.Reset(poll)
		select {
		case <-deadlineCtx.Done():
			return last, deadlineCtx.Err()
		case <-timer.C:
		}
	}
}

// observationFromRecorder maps the recorder reports. An epoch the recorder has
// not reported on is absent: recovery starts it and a finalizing epoch without
// media expires.
// A recording recorder reports after every uploaded segment. One silent for
// this long was killed without reporting, so it can no longer seal its epoch.
const recorderLostAfter = 20 * time.Second

func observationFromRecorder(epoch store.VoiceMediaEpoch, now time.Time) providerObservation {
	observation := providerObservation{State: "unknown", Missing: true, EgressID: epoch.StagingPrefix}
	if epoch.RecorderState.Valid {
		observation.Missing = false
	}
	switch epoch.RecorderState.String {
	case "active":
		observation.State = "active"
		if epoch.RecorderReportedAt.Valid && now.Sub(epoch.RecorderReportedAt.Time) > recorderLostAfter {
			observation.State = "failed"
		}
	case "available":
		observation.State = "available"
		observation.PlaylistObjectKey = epoch.StagingPrefix + ".m3u8"
	case "failed":
		observation.State = "failed"
	}
	if epoch.RecorderStartedAt.Valid {
		observation.StartedAt = epoch.RecorderStartedAt.Time
	}
	if epoch.RecorderArchivedThroughMs.Valid {
		observation.ArchivedThroughMS = epoch.RecorderArchivedThroughMs.Int64
	}
	return observation
}
