package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func (a *App) registerMeetingWorkspace() {
	var localSynth meetingworkspace.PreBriefSynthesizer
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

	var runtimeSynth meetingworkspace.PreBriefSynthesizer
	if models, err := roomagent.NewModelCallClient(a.cfg.NodeServicesURL, a.cfg.NodeServicesInternalToken); err == nil && models != nil {
		runtimeSynth = meetingworkspace.NewRuntimePreBriefSynthesizer(models)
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

	a.meetingWorkspace = meetingworkspace.New(meetingworkspace.Config{
		Pool:                       a.pool,
		Logger:                     a.logger,
		PublishToRoom:              a.publishMeetingSummaryToRoom,
		LoadMemorySummary:          a.loadMeetingSummaryFromMemory,
		IsAirgapped:                airgap.Enabled,
		IsCloudBlocked:             a.ephemeralChatEnterpriseCloudBlocked,
		PreBriefLocalSynthesizer:   localSynth,
		PreBriefRuntimeSynthesizer: runtimeSynth,
		AudioObjectExists:          audioExists,
	})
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
