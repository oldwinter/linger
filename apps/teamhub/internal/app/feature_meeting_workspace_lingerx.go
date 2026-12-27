package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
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
	meetingRetranscribeMaxPCMBytes   = 128 << 20
)

func (a *App) registerMeetingWorkspace(models *roomagent.ModelCallClient, deps Deps) {
	airgapFn := deps.MeetingAirgapChecker
	if airgapFn == nil {
		airgapFn = airgap.Enabled
	}

	localSynth := deps.MeetingPreBriefLocalSynthesizer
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

	runtimeSynth := deps.MeetingPreBriefRuntimeSynthesizer
	if runtimeSynth == nil && models != nil {
		runtimeSynth = meetingworkspace.NewRuntimePreBriefSynthesizer(models)
	}

	audioDeleter := deps.MeetingAudioDeleter
	if audioDeleter == nil && a.artifacts != nil {
		audioDeleter = a.artifacts.Delete
	}

	var audioExists meetingworkspace.AudioObjectChecker
	if a.artifacts != nil {
		audioExists = func(ctx context.Context, objectKey string) (bool, error) {
			_, err := a.artifacts.Head(ctx, objectKey)
			if errors.Is(err, os.ErrNotExist) {
				return false, nil
			}
			if err != nil {
				return false, err
			}
			return true, nil
		}
	}

	retranscriber := deps.MeetingAudioRetranscriber
	if retranscriber == nil {
		retranscriber = a.retranscribeMeetingAudio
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

	utterances := make([]meetingworkspace.RetranscribedUtterance, 0, len(req.AudioSegments)*4)
	for _, seg := range req.AudioSegments {
		pcm, decErr := a.decodeRetainedAudioToPCM(ctx, seg)
		if decErr != nil {
			return meetingworkspace.RetranscribeAudioResult{}, decErr
		}
		if len(pcm) == 0 {
			continue
		}
		results, trErr := transcriber.TranscribeArchivePCM(ctx, pcm)
		if trErr != nil {
			return meetingworkspace.RetranscribeAudioResult{}, fmt.Errorf("retranscribe segment %d: %w", seg.SegmentIndex, trErr)
		}
		for _, r := range results {
			text := strings.TrimSpace(r.Text)
			if text == "" {
				continue
			}
			utterances = append(utterances, meetingworkspace.RetranscribedUtterance{
				StartOffsetMS:       seg.TimelineOffsetMS + max(int64(0), r.StartMS),
				EndOffsetMS:         seg.TimelineOffsetMS + max(r.StartMS+1, r.EndMS),
				SpeakerID:           strings.TrimSpace(r.SpeakerID),
				Text:                text,
				CaptureSegmentIndex: seg.SegmentIndex,
			})
		}
	}

	return meetingworkspace.RetranscribeAudioResult{
		STTProvider: speech.ActiveSpeechProvider,
		STTModelID:  modelID,
		Utterances:  utterances,
	}, nil
}

func (a *App) decodeRetainedAudioToPCM(ctx context.Context, seg meetingworkspace.RetainedAudioSegmentRef) ([]byte, error) {
	reader, err := a.artifacts.Open(ctx, seg.ObjectKey)
	if errors.Is(err, os.ErrNotExist) {
		return nil, meetingworkspace.ErrAudioNotRetained
	}
	if err != nil {
		return nil, fmt.Errorf("open retained audio object: %w", err)
	}
	defer reader.Close()

	if strings.EqualFold(seg.MediaType, "audio/pcm") || strings.HasSuffix(strings.ToLower(seg.Filename), ".pcm") {
		return io.ReadAll(io.LimitReader(reader, meetingRetranscribeMaxPCMBytes))
	}

	dir, err := os.MkdirTemp("", ".meeting-retranscribe-*")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()

	inPath := filepath.Join(dir, "input.audio")
	outPath := filepath.Join(dir, "output.pcm")
	inFile, err := os.Create(inPath)
	if err != nil {
		return nil, err
	}
	_, copyErr := io.Copy(inFile, io.LimitReader(reader, meetingRetranscribeMaxPCMBytes))
	closeErr := inFile.Close()
	if copyErr != nil || closeErr != nil {
		return nil, errors.Join(copyErr, closeErr)
	}

	ffmpeg := "ffmpeg"
	if strings.TrimSpace(a.cfg.Voice.MediaToolsBin) != "" {
		candidate := filepath.Join(a.cfg.Voice.MediaToolsBin, "ffmpeg")
		if _, statErr := os.Stat(candidate); statErr == nil {
			ffmpeg = candidate
		}
	}
	resolved, lookErr := exec.LookPath(ffmpeg)
	if lookErr != nil {
		return nil, meetingworkspace.ErrSTTUnavailable
	}
	decodeCtx, cancel := context.WithTimeout(ctx, meetingRetranscribeDecodeTimeout)
	defer cancel()
	cmd := voicemedia.NewCommandContext(
		decodeCtx, resolved,
		"-hide_banner", "-loglevel", "error", "-y",
		"-i", inPath, "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "s16le", outPath,
	)
	if out, cmdErr := cmd.CombinedOutput(); cmdErr != nil {
		return nil, fmt.Errorf("decode meeting audio for retranscribe: %w: %s", cmdErr, strings.TrimSpace(string(out)))
	}
	outFile, err := os.Open(outPath)
	if err != nil {
		return nil, err
	}
	defer outFile.Close()
	return io.ReadAll(io.LimitReader(outFile, meetingRetranscribeMaxPCMBytes))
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
