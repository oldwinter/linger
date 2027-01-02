package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	meetingRetranscribeDecodeTimeout = 5 * time.Minute
	// 512 MiB raw input limit and 1 GiB decoded 16 kHz mono s16le PCM limit
	// (~9 hours of speech). Exceeding either cap fails closed with
	// errRetainedAudioTruncated instead of silently dropping tail speech.
	meetingRetranscribeMaxRawBytes = 512 << 20
	meetingRetranscribeMaxPCMBytes = 1 << 30
	meetingExportMaxRawBytes       = 512 << 20
	meetingPCMBytesPerMS           = meetingworkspace.ExportAudioSampleRate * meetingworkspace.ExportAudioChannels * 2 / 1000
)

var errRetainedAudioTruncated = errors.New("retained meeting audio exceeds maximum decodable size; refusing truncated transcription")

// MeetingLifecycleTestHooks overrides meeting lifecycle collaborators inside
// integration tests without changing production App wiring.
type MeetingLifecycleTestHooks struct {
	RetranscribeAudio          meetingworkspace.AudioRetranscriber
	DeleteAudioObject          meetingworkspace.AudioObjectDeleter
	IsAirgapped                func() bool
	PreBriefLocalSynthesizer   meetingworkspace.PreBriefSynthesizer
	PreBriefRuntimeSynthesizer meetingworkspace.PreBriefSynthesizer
}

func (a *App) registerMeetingWorkspace() {
	a.initMeetingWorkspace(MeetingLifecycleTestHooks{})
}

// SetMeetingLifecycleTestHooksForTest re-initializes the meeting workspace
// service with deterministic test overrides while preserving real defaults for
// any unset hook.
func (a *App) SetMeetingLifecycleTestHooksForTest(hooks MeetingLifecycleTestHooks) {
	a.initMeetingWorkspace(hooks)
}

func (a *App) initMeetingWorkspace(hooks MeetingLifecycleTestHooks) {
	airgapFn := hooks.IsAirgapped
	if airgapFn == nil {
		airgapFn = airgap.Enabled
	}

	localSynth := hooks.PreBriefLocalSynthesizer
	if localSynth == nil {
		var completer agentpackage.PreviewCompleter
		if a.batchModel != nil {
			completer = a.batchModel
		} else if c, err := agentpackage.NewLoopbackCompleter(a.cfg.LocalInferenceURL, agentpackage.DefaultPreviewTimeout); err == nil {
			completer = c
		}
		if completer != nil {
			localSynth = meetingworkspace.NewLoopbackPreBriefSynthesizer(func(ctx context.Context, systemPrompt, userPrompt string, maxTokens int) (string, error) {
				return completer.Complete(ctx, agentpackage.PreviewCompletionRequest{
					SystemPrompt: systemPrompt,
					Messages:     []agentpackage.PreviewMessage{{Role: "user", Content: userPrompt}},
					MaxTokens:    maxTokens,
				})
			})
		}
	}

	runtimeSynth := hooks.PreBriefRuntimeSynthesizer
	if runtimeSynth == nil {
		if models, err := roomagent.NewModelCallClient(a.cfg.NodeServicesURL, a.cfg.NodeServicesInternalToken); err == nil && models != nil {
			runtimeSynth = meetingworkspace.NewRuntimePreBriefSynthesizer(models)
		}
	}

	audioDeleter := hooks.DeleteAudioObject
	if audioDeleter == nil && a.artifacts != nil {
		audioDeleter = a.artifacts.Delete
	}

	var audioExists meetingworkspace.AudioObjectChecker
	if a.artifacts != nil {
		if checker, ok := a.artifacts.(artifact.ExistenceObjectStore); ok {
			audioExists = checker.Exists
		} else {
			audioExists = func(ctx context.Context, objectKey string) (bool, error) {
				_, err := a.artifacts.Head(ctx, objectKey)
				if errors.Is(err, os.ErrNotExist) || errors.Is(err, artifact.ErrNotFound) {
					return false, nil
				}
				if err != nil {
					return false, err
				}
				return true, nil
			}
		}
	}

	retranscriber := hooks.RetranscribeAudio
	if retranscriber == nil {
		retranscriber = a.retranscribeMeetingAudio
	}

	var sliceDecoder meetingworkspace.AudioSegmentSliceDecoder
	if a.artifacts != nil {
		sliceDecoder = a.decodeMeetingAudioSegmentSlice
	}

	a.meetingWorkspace = meetingworkspace.New(meetingworkspace.Config{
		Pool:                       a.pool,
		Logger:                     a.logger,
		PublishToRoom:              a.publishMeetingSummaryToRoom,
		LoadMemorySummary:          a.loadMeetingSummaryFromMemory,
		IsAirgapped:                airgapFn,
		IsCloudBlocked:             a.ephemeralChatEnterpriseCloudBlocked,
		PreBriefLocalSynthesizer:   localSynth,
		PreBriefRuntimeSynthesizer: runtimeSynth,
		DeleteAudioObject:          audioDeleter,
		AudioObjectExists:          audioExists,
		RetranscribeAudio:          retranscriber,
		DecodeAudioSegmentSlice:    sliceDecoder,
		TriggerSummaryRefresh:      a.triggerMeetingSummaryRefresh,
		LoadVoiceSettings:          a.loadVoiceSettingsForMeeting,
	})
}

// SweepMeetingAudioRetentionAtForTest exposes the independent audio retention
// sweeper at a deterministic clock timestamp for integration tests.
func (a *App) SweepMeetingAudioRetentionAtForTest(ctx context.Context, now time.Time) (meetingworkspace.AudioRetentionSweepReport, error) {
	if a.meetingWorkspace == nil {
		return meetingworkspace.AudioRetentionSweepReport{}, nil
	}
	return a.meetingWorkspace.SweepAudioRetentionAt(ctx, now)
}

func (a *App) loadVoiceSettingsForMeeting(ctx context.Context, accountID, tenantID string) (meetingworkspace.VoiceSettingsSnapshot, error) {
	if a.voice == nil {
		return meetingworkspace.VoiceSettingsSnapshot{
			SpeechProvider:       voice.SpeechProviderAuto,
			Language:             voice.DefaultVoiceLanguage,
			SpokenLanguages:      []string{},
			CustomVocabulary:     []string{},
			AudioRetentionPolicy: voice.DefaultAudioRetentionPolicy,
		}, nil
	}
	s, err := a.voice.VoiceSettings(ctx, accountID, tenantID)
	if err != nil {
		return meetingworkspace.VoiceSettingsSnapshot{}, err
	}
	snap := meetingworkspace.VoiceSettingsSnapshot{
		SpeechProvider:        s.SpeechProvider,
		Language:              s.Language,
		SpokenLanguages:       append([]string(nil), s.SpokenLanguages...),
		CustomVocabulary:      append([]string(nil), s.CustomVocabulary...),
		SummaryOutputLanguage: s.SummaryOutputLanguage,
		AudioRetentionPolicy:  s.AudioRetentionPolicy,
	}
	if s.LocalComputerID != nil {
		snap.LocalComputerID = *s.LocalComputerID
	}
	if s.LocalModelID != nil {
		snap.LocalModelID = *s.LocalModelID
	}
	return snap, nil
}

func (a *App) triggerMeetingSummaryRefresh(ctx context.Context, tenantID, ownerActorID, captureSessionID string) (string, error) {
	status := "pending"
	if a.memory != nil {
		res, err := a.memory.RegenerateMeetingSummaryWithOptions(
			ctx,
			tenantID,
			ownerActorID,
			captureSessionID,
			memoryclient.MeetingSummaryRegenerateOptions{Force: true},
		)
		if err != nil {
			return "", err
		}
		if res.SummaryStatus != "" {
			status = string(res.SummaryStatus)
		}
	}
	if a.voice != nil && a.voiceQuickNotes != nil {
		if qnErr := a.voice.TriggerManualQuickNotes(ctx, tenantID, ownerActorID, captureSessionID); qnErr != nil && a.logger != nil {
			a.logger.Warn("trigger manual quick notes after meeting update", "capture_session_id", captureSessionID, "error", qnErr)
		}
	}
	return status, nil
}

type decodedPCMFile struct {
	file    *os.File
	size    int64
	cleanup func()
}

func (d *decodedPCMFile) Close() {
	if d == nil {
		return
	}
	if d.file != nil {
		_ = d.file.Close()
	}
	if d.cleanup != nil {
		d.cleanup()
	}
}

func (a *App) retranscribeMeetingAudio(
	ctx context.Context,
	req meetingworkspace.RetranscribeAudioRequest,
) (meetingworkspace.RetranscribeAudioResult, error) {
	if a.artifacts == nil || a.voice == nil {
		return meetingworkspace.RetranscribeAudioResult{}, meetingworkspace.ErrSTTUnavailable
	}

	sonioxKey := ""
	if !req.AirgapEnabled && a.voiceKeys != nil {
		if key, err := a.voiceKeys.Effective(ctx, voicekey.Soniox); err == nil {
			sonioxKey = strings.TrimSpace(key)
		}
	}
	speech, err := a.voice.ResolveSpeechState(
		ctx,
		req.AccountID,
		req.TenantID,
		req.OwnerActorID,
		!req.AirgapEnabled && sonioxKey != "",
		a.voiceLocalSpeech,
		a.voiceLocalASRURL,
		time.Now().UTC(),
	)
	if err != nil {
		return meetingworkspace.RetranscribeAudioResult{}, err
	}
	if req.AirgapEnabled && speech.ActiveSpeechProvider == "cloud" {
		return meetingworkspace.RetranscribeAudioResult{}, meetingworkspace.ErrAirgapBlocked
	}
	if speech.ActiveSpeechProvider == "none" || speech.Dispatch == nil {
		if req.AirgapEnabled {
			return meetingworkspace.RetranscribeAudioResult{}, meetingworkspace.ErrAirgapBlocked
		}
		return meetingworkspace.RetranscribeAudioResult{}, meetingworkspace.ErrSTTUnavailable
	}

	var (
		transcriber voicetranscription.ArchiveTranscriber
		modelID     string
	)
	switch speech.ActiveSpeechProvider {
	case "local":
		localCfg := voicetranscription.LocalConfig{
			RelayURL:   a.cfg.NodeServicesURL,
			RelayToken: a.cfg.NodeServicesInternalToken,
			DirectURL:  a.cfg.Voice.LocalASRURL,
		}
		t, buildErr := voicetranscription.NewLocalTranscriber(localCfg, voicetranscription.LocalTarget{
			TenantID:          req.TenantID,
			OwnerActorID:      req.OwnerActorID,
			ComputerID:        speech.Dispatch.ComputerID,
			ModelID:           speech.Dispatch.ModelID,
			Language:          speech.Dispatch.Language,
			SpokenLanguages:   req.SpokenLanguages,
			CustomVocabulary:  req.CustomVocabulary,
			UseGPU:            speech.Dispatch.UseGPU,
			KeepLoadedSeconds: speech.Dispatch.KeepLoadedSeconds,
		})
		if buildErr != nil {
			return meetingworkspace.RetranscribeAudioResult{}, meetingworkspace.ErrSTTUnavailable
		}
		transcriber = t
		modelID = speech.Dispatch.ModelID
	case "cloud":
		if req.AirgapEnabled {
			return meetingworkspace.RetranscribeAudioResult{}, meetingworkspace.ErrAirgapBlocked
		}
		keyed := voicetranscription.NewKeyedSonioxTranscriber(func(context.Context) (string, error) {
			return sonioxKey, nil
		}, voicetranscription.SonioxConfig{LanguageHints: voicetranscription.SonioxLanguageHints})
		transcriber = keyed.WithSpeechOptions(req.SpokenLanguages, req.CustomVocabulary)
		modelID = "soniox"
	default:
		return meetingworkspace.RetranscribeAudioResult{}, meetingworkspace.ErrSTTUnavailable
	}

	utterances, err := transcribeRetainedAudioSegments(
		ctx,
		req.AudioSegments,
		transcriber,
		speech.ActiveSpeechProvider == "local",
		func(ctx context.Context, seg meetingworkspace.RetainedAudioSegmentRef) (*decodedPCMFile, error) {
			return a.decodeRetainedAudioToPCMFile(ctx, seg, meetingRetranscribeMaxRawBytes, meetingRetranscribeMaxPCMBytes)
		},
	)
	if err != nil {
		return meetingworkspace.RetranscribeAudioResult{}, err
	}

	return meetingworkspace.RetranscribeAudioResult{
		STTProvider: speech.ActiveSpeechProvider,
		STTModelID:  modelID,
		Utterances:  utterances,
	}, nil
}

func transcribeRetainedAudioSegments(
	ctx context.Context,
	segments []meetingworkspace.RetainedAudioSegmentRef,
	transcriber voicetranscription.ArchiveTranscriber,
	localProvider bool,
	decodeFn func(ctx context.Context, seg meetingworkspace.RetainedAudioSegmentRef) (*decodedPCMFile, error),
) ([]meetingworkspace.RetranscribedUtterance, error) {
	utterances := make([]meetingworkspace.RetranscribedUtterance, 0, len(segments)*4)
	for _, seg := range segments {
		decoded, decErr := decodeFn(ctx, seg)
		if decErr != nil {
			return nil, decErr
		}
		if decoded == nil || decoded.size == 0 {
			decoded.Close()
			continue
		}
		results, trErr := voicemedia.TranscribeArchivePCMReader(ctx, decoded.file, decoded.size, transcriber, localProvider)
		decoded.Close()
		if trErr != nil {
			return nil, fmt.Errorf("retranscribe segment %d: %w", seg.SegmentIndex, trErr)
		}
		for _, r := range results {
			text := strings.TrimSpace(r.Text)
			if text == "" {
				continue
			}
			startMS := seg.TimelineOffsetMS + max(int64(0), r.StartMS)
			endMS := seg.TimelineOffsetMS + max(r.StartMS+1, r.EndMS)
			utterances = append(utterances, meetingworkspace.RetranscribedUtterance{
				StartOffsetMS:       startMS,
				EndOffsetMS:         endMS,
				SpeakerID:           strings.TrimSpace(r.SpeakerID),
				Text:                text,
				CaptureSegmentID:    seg.SegmentID,
				CaptureSegmentIndex: seg.SegmentIndex,
			})
		}
	}
	return utterances, nil
}

func (a *App) decodeRetainedAudioToPCMFile(
	ctx context.Context,
	seg meetingworkspace.RetainedAudioSegmentRef,
	maxRawBytes, maxPCMBytes int64,
) (*decodedPCMFile, error) {
	reader, err := a.artifacts.Open(ctx, seg.ObjectKey)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, artifact.ErrNotFound) {
		return nil, meetingworkspace.ErrAudioNotRetained
	}
	if err != nil {
		return nil, fmt.Errorf("open retained audio object: %w", err)
	}
	defer reader.Close()
	return decodeAudioReaderToPCMFile(ctx, reader, seg.MediaType, seg.Filename, a.cfg.Voice.MediaToolsBin, maxRawBytes, maxPCMBytes)
}

func decodeAudioReaderToPCMFile(
	ctx context.Context,
	reader io.Reader,
	mediaType, filename, mediaToolsBin string,
	maxRawBytes, maxPCMBytes int64,
) (*decodedPCMFile, error) {
	dir, err := os.MkdirTemp("", ".meeting-retranscribe-*")
	if err != nil {
		return nil, err
	}
	cleanupDir := func() { _ = os.RemoveAll(dir) }
	keepDir := false
	defer func() {
		if !keepDir {
			cleanupDir()
		}
	}()

	isRawPCM := strings.EqualFold(strings.TrimSpace(mediaType), "audio/pcm") ||
		strings.HasSuffix(strings.ToLower(strings.TrimSpace(filename)), ".pcm")
	if isRawPCM {
		outPath := filepath.Join(dir, "output.pcm")
		outFile, createErr := os.Create(outPath)
		if createErr != nil {
			return nil, createErr
		}
		written, copyErr := io.Copy(outFile, io.LimitReader(reader, maxPCMBytes+1))
		if copyErr != nil {
			_ = outFile.Close()
			return nil, copyErr
		}
		if written > maxPCMBytes {
			_ = outFile.Close()
			return nil, fmt.Errorf("%w (pcm limit %d bytes)", errRetainedAudioTruncated, maxPCMBytes)
		}
		if written%2 != 0 {
			_ = outFile.Close()
			return nil, fmt.Errorf("retained PCM audio has odd byte length (%d)", written)
		}
		if _, seekErr := outFile.Seek(0, io.SeekStart); seekErr != nil {
			_ = outFile.Close()
			return nil, seekErr
		}
		keepDir = true
		return &decodedPCMFile{file: outFile, size: written, cleanup: cleanupDir}, nil
	}

	inPath := filepath.Join(dir, "input.audio")
	inFile, err := os.Create(inPath)
	if err != nil {
		return nil, err
	}
	rawWritten, copyErr := io.Copy(inFile, io.LimitReader(reader, maxRawBytes+1))
	closeErr := inFile.Close()
	if copyErr != nil || closeErr != nil {
		return nil, errors.Join(copyErr, closeErr)
	}
	if rawWritten > maxRawBytes {
		return nil, fmt.Errorf("%w (raw limit %d bytes)", errRetainedAudioTruncated, maxRawBytes)
	}
	if rawWritten == 0 {
		outPath := filepath.Join(dir, "output.pcm")
		emptyFile, createErr := os.Create(outPath)
		if createErr != nil {
			return nil, createErr
		}
		keepDir = true
		return &decodedPCMFile{file: emptyFile, size: 0, cleanup: cleanupDir}, nil
	}

	isWAV := strings.EqualFold(strings.TrimSpace(mediaType), "audio/wav") ||
		strings.EqualFold(strings.TrimSpace(mediaType), "audio/x-wav") ||
		strings.HasSuffix(strings.ToLower(strings.TrimSpace(filename)), ".wav")
	if isWAV {
		if wavPCM, wavErr := extractPCM16kMonoFromWAVFile(inPath, filepath.Join(dir, "output.pcm"), maxPCMBytes); wavErr == nil {
			wavPCM.cleanup = cleanupDir
			keepDir = true
			return wavPCM, nil
		} else if errors.Is(wavErr, errRetainedAudioTruncated) {
			return nil, wavErr
		}
	}

	if _, sniffErr := voicemedia.SniffSingleFileAudioContainerFile(inPath); sniffErr != nil {
		return nil, fmt.Errorf("%w: %w", meetingworkspace.ErrInvalidInput, sniffErr)
	}

	ffmpegPath, lookErr := resolveFFmpegBinary(mediaToolsBin)
	if lookErr != nil {
		return nil, meetingworkspace.ErrSTTUnavailable
	}
	outPath := filepath.Join(dir, "output.pcm")
	pcmSize, cmdErr := voicemedia.DecodeSingleFileAudioToPCMFile(
		ctx, ffmpegPath, inPath, outPath, maxPCMBytes, meetingRetranscribeDecodeTimeout, 0, 0,
	)
	if cmdErr != nil {
		if errors.Is(cmdErr, voicemedia.ErrDecodedPCMExceedsLimit) {
			return nil, fmt.Errorf("%w: %w", errRetainedAudioTruncated, cmdErr)
		}
		if errors.Is(cmdErr, voicemedia.ErrUnsupportedAudioContainer) {
			return nil, fmt.Errorf("%w: %w", meetingworkspace.ErrInvalidInput, cmdErr)
		}
		return nil, fmt.Errorf("decode meeting audio via ffmpeg: %w", cmdErr)
	}
	if pcmSize == 0 {
		return nil, errors.New("decoded meeting audio produced zero PCM bytes for non-empty source")
	}
	if pcmSize%2 != 0 {
		return nil, fmt.Errorf("decoded meeting audio has odd PCM byte count (%d)", pcmSize)
	}
	outFile, err := os.Open(outPath)
	if err != nil {
		return nil, err
	}
	keepDir = true
	return &decodedPCMFile{file: outFile, size: pcmSize, cleanup: cleanupDir}, nil
}

func (a *App) decodeMeetingAudioSegmentSlice(
	ctx context.Context,
	slice meetingworkspace.AudioSegmentTrimSlice,
) ([]byte, error) {
	if a.artifacts == nil {
		return nil, meetingworkspace.ErrSTTUnavailable
	}
	if slice.LocalStartMS < 0 || slice.LocalEndMS <= slice.LocalStartMS {
		return nil, fmt.Errorf("%w: invalid audio segment slice bounds", meetingworkspace.ErrInvalidInput)
	}
	durationMS := slice.LocalEndMS - slice.LocalStartMS
	if durationMS > meetingworkspace.MaxExportAudioTotalMS {
		return nil, fmt.Errorf("%w: requested audio slice exceeds export limit", meetingworkspace.ErrInvalidInput)
	}
	if slice.LocalStartMS > math.MaxInt64/meetingPCMBytesPerMS {
		return nil, fmt.Errorf("%w: audio segment slice start offset overflows bounds", meetingworkspace.ErrInvalidInput)
	}
	wantBytes := durationMS * meetingPCMBytesPerMS

	reader, err := a.artifacts.Open(ctx, slice.AudioObjectKey)
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, artifact.ErrNotFound) {
		return nil, meetingworkspace.ErrAudioNotRetained
	}
	if err != nil {
		return nil, fmt.Errorf("open segment audio object %s: %w", slice.AudioObjectKey, err)
	}
	defer reader.Close()

	mediaType := strings.ToLower(strings.TrimSpace(slice.AudioMediaType))
	startByte := slice.LocalStartMS * meetingPCMBytesPerMS

	if mediaType == "audio/pcm" {
		if _, err := io.CopyN(io.Discard, reader, startByte); err != nil {
			if errors.Is(err, io.EOF) {
				return nil, meetingworkspace.ErrAudioNotRetained
			}
			return nil, err
		}
		buf := make([]byte, wantBytes)
		n, readErr := io.ReadFull(reader, buf)
		if readErr != nil && !errors.Is(readErr, io.ErrUnexpectedEOF) && !errors.Is(readErr, io.EOF) {
			return nil, readErr
		}
		if n == 0 {
			return nil, meetingworkspace.ErrAudioNotRetained
		}
		if n%2 != 0 {
			n--
		}
		return buf[:n], nil
	}

	dir, err := os.MkdirTemp("", ".meeting-audio-export-*")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()

	inPath := filepath.Join(dir, "segment.audio")
	inFile, err := os.Create(inPath)
	if err != nil {
		return nil, err
	}
	rawWritten, copyErr := io.Copy(inFile, io.LimitReader(reader, meetingExportMaxRawBytes+1))
	closeErr := inFile.Close()
	if copyErr != nil || closeErr != nil {
		return nil, errors.Join(copyErr, closeErr)
	}
	if rawWritten > meetingExportMaxRawBytes {
		return nil, fmt.Errorf("%w (raw limit %d bytes)", errRetainedAudioTruncated, meetingExportMaxRawBytes)
	}

	if mediaType == "audio/wav" || mediaType == "audio/x-wav" {
		if pcmSlice, ok, wavErr := slicePCM16kMonoWAVFile(inPath, startByte, wantBytes); wavErr != nil {
			return nil, wavErr
		} else if ok {
			return pcmSlice, nil
		}
	}

	if _, sniffErr := voicemedia.SniffSingleFileAudioContainerFile(inPath); sniffErr != nil {
		return nil, fmt.Errorf("%w: %w", meetingworkspace.ErrInvalidInput, sniffErr)
	}

	ffmpegPath, lookErr := resolveFFmpegBinary(a.cfg.Voice.MediaToolsBin)
	if lookErr != nil {
		return nil, meetingworkspace.ErrSTTUnavailable
	}
	outPath := filepath.Join(dir, "slice.pcm")
	maxSlicePCMBytes := min(wantBytes+(64<<10), int64(meetingworkspace.MaxExportAudioTotalMS)*meetingPCMBytesPerMS+(64<<10))
	if _, cmdErr := voicemedia.DecodeSingleFileAudioToPCMFile(
		ctx, ffmpegPath, inPath, outPath, maxSlicePCMBytes, meetingRetranscribeDecodeTimeout,
		slice.LocalStartMS, durationMS,
	); cmdErr != nil {
		if errors.Is(cmdErr, voicemedia.ErrDecodedPCMExceedsLimit) {
			return nil, fmt.Errorf("%w: %w", errRetainedAudioTruncated, cmdErr)
		}
		if errors.Is(cmdErr, voicemedia.ErrUnsupportedAudioContainer) {
			return nil, fmt.Errorf("%w: %w", meetingworkspace.ErrInvalidInput, cmdErr)
		}
		return nil, fmt.Errorf("slice segment audio via ffmpeg: %w", cmdErr)
	}
	pcmBytes, readErr := os.ReadFile(outPath)
	if readErr != nil {
		return nil, readErr
	}
	if len(pcmBytes) > int(wantBytes) {
		pcmBytes = pcmBytes[:wantBytes]
	}
	if len(pcmBytes)%2 != 0 {
		pcmBytes = pcmBytes[:len(pcmBytes)-1]
	}
	return pcmBytes, nil
}

func resolveFFmpegBinary(mediaToolsBin string) (string, error) {
	ffmpeg := "ffmpeg"
	if strings.TrimSpace(mediaToolsBin) != "" {
		candidate := filepath.Join(mediaToolsBin, "ffmpeg")
		if _, statErr := os.Stat(candidate); statErr == nil {
			ffmpeg = candidate
		}
	}
	return exec.LookPath(ffmpeg)
}

type wavPCMDataRegion struct {
	dataOffset int64
	dataSize   int64
}

func inspectPCM16kMonoWAV(f *os.File) (wavPCMDataRegion, bool, error) {
	info, err := f.Stat()
	if err != nil {
		return wavPCMDataRegion{}, false, err
	}
	fileSize := info.Size()
	if fileSize < 44 {
		return wavPCMDataRegion{}, false, nil
	}
	var riff [12]byte
	if _, err := f.ReadAt(riff[:], 0); err != nil {
		return wavPCMDataRegion{}, false, err
	}
	if !bytes.Equal(riff[0:4], []byte("RIFF")) || !bytes.Equal(riff[8:12], []byte("WAVE")) {
		return wavPCMDataRegion{}, false, nil
	}
	var (
		offset  int64 = 12
		fmtOK   bool
		hasData bool
		region  wavPCMDataRegion
	)
	var chunkHdr [8]byte
	for offset+8 <= fileSize {
		if _, err := f.ReadAt(chunkHdr[:], offset); err != nil {
			return wavPCMDataRegion{}, false, err
		}
		chunkID := string(chunkHdr[0:4])
		chunkSize := int64(binary.LittleEndian.Uint32(chunkHdr[4:8]))
		payloadStart := offset + 8
		if payloadStart+chunkSize > fileSize {
			chunkSize = fileSize - payloadStart
		}
		switch chunkID {
		case "fmt ":
			if chunkSize < 16 {
				return wavPCMDataRegion{}, false, nil
			}
			var fmtBuf [16]byte
			if _, err := f.ReadAt(fmtBuf[:], payloadStart); err != nil {
				return wavPCMDataRegion{}, false, err
			}
			audioFormat := binary.LittleEndian.Uint16(fmtBuf[0:2])
			channels := binary.LittleEndian.Uint16(fmtBuf[2:4])
			sampleRate := binary.LittleEndian.Uint32(fmtBuf[4:8])
			bitsPerSample := binary.LittleEndian.Uint16(fmtBuf[14:16])
			if audioFormat != 1 || channels != 1 || sampleRate != 16_000 || bitsPerSample != 16 {
				return wavPCMDataRegion{}, false, nil
			}
			fmtOK = true
		case "data":
			region = wavPCMDataRegion{dataOffset: payloadStart, dataSize: chunkSize}
			hasData = true
		}
		next := payloadStart + chunkSize
		if chunkSize%2 == 1 {
			next++
		}
		if next <= offset {
			break
		}
		offset = next
		if fmtOK && hasData {
			return region, true, nil
		}
	}
	return wavPCMDataRegion{}, false, nil
}

func extractPCM16kMonoFromWAVFile(inPath, outPath string, maxPCMBytes int64) (*decodedPCMFile, error) {
	inFile, err := os.Open(inPath)
	if err != nil {
		return nil, err
	}
	defer inFile.Close()
	region, ok, err := inspectPCM16kMonoWAV(inFile)
	if err != nil || !ok {
		return nil, errors.New("not native 16kHz mono PCM WAV")
	}
	if region.dataSize > maxPCMBytes {
		return nil, fmt.Errorf("%w (wav pcm %d bytes exceeds limit %d)", errRetainedAudioTruncated, region.dataSize, maxPCMBytes)
	}
	if region.dataSize%2 != 0 {
		return nil, fmt.Errorf("wav pcm payload has odd byte count (%d)", region.dataSize)
	}
	outFile, err := os.Create(outPath)
	if err != nil {
		return nil, err
	}
	written, copyErr := io.Copy(outFile, io.NewSectionReader(inFile, region.dataOffset, region.dataSize))
	if copyErr != nil {
		_ = outFile.Close()
		return nil, copyErr
	}
	if _, seekErr := outFile.Seek(0, io.SeekStart); seekErr != nil {
		_ = outFile.Close()
		return nil, seekErr
	}
	return &decodedPCMFile{file: outFile, size: written}, nil
}

func slicePCM16kMonoWAVFile(inPath string, startByte, wantBytes int64) ([]byte, bool, error) {
	inFile, err := os.Open(inPath)
	if err != nil {
		return nil, false, err
	}
	defer inFile.Close()
	region, ok, err := inspectPCM16kMonoWAV(inFile)
	if err != nil || !ok {
		return nil, false, err
	}
	if startByte >= region.dataSize {
		return nil, true, meetingworkspace.ErrAudioNotRetained
	}
	avail := region.dataSize - startByte
	readLen := min(wantBytes, avail)
	if readLen%2 != 0 {
		readLen--
	}
	buf := make([]byte, readLen)
	n, readErr := inFile.ReadAt(buf, region.dataOffset+startByte)
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		return nil, true, readErr
	}
	return buf[:n], true, nil
}

func (a *App) publishMeetingSummaryToRoom(ctx context.Context, accountID, roomID, markdown string) (string, error) {
	if a.collaboration == nil {
		return "", errors.New("collaboration service is unavailable")
	}
	var seg httpapi.MessageSegment
	if err := seg.FromTextSegment(httpapi.TextSegment{
		Type:    "text",
		Content: markdown,
	}); err != nil {
		return "", fmt.Errorf("build meeting share text segment: %w", err)
	}
	msgReq := httpapi.MessageCreateRequest{
		RawMessage: markdown,
		Segments:   []httpapi.MessageSegment{seg},
	}
	content, err := collaboration.NormalizeMessageCreateRequest(msgReq)
	if err != nil {
		return "", fmt.Errorf("%w: %w", meetingworkspace.ErrInvalidInput, err)
	}
	res, err := a.collaboration.CreateMessage(ctx, accountID, roomID, msgReq, content, idgen.New("mshare"))
	if err != nil {
		return "", err
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(res.Body, &created); err != nil {
		return "", fmt.Errorf("decode created room message: %w", err)
	}
	return created.ID, nil
}

func (a *App) loadMeetingSummaryFromMemory(ctx context.Context, tenantID, ownerActorID, captureSessionID string) (string, string, error) {
	if a.memory == nil {
		return "", "", errors.New("memory service is unavailable")
	}
	digest := sha256.Sum256([]byte("meeting\x00" + tenantID + "\x00" + captureSessionID))
	entryID := "meeting_" + hex.EncodeToString(digest[:])[:24]
	entry, err := a.memory.GetPersonalMemoryEntry(ctx, tenantID, ownerActorID, entryID)
	if err != nil {
		return "", "", err
	}
	summary := strings.TrimSpace(entry.Content)
	if summary == "" {
		summary = strings.TrimSpace(entry.Summary)
	}
	return strings.TrimSpace(entry.Title), summary, nil
}
