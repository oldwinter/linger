package app

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
)

func (a *App) liveReplyRoom(ctx context.Context, voiceSessionID string) (string, error) {
	if a.liveReplyRoomGetter != nil {
		return a.liveReplyRoomGetter(ctx, voiceSessionID)
	}
	return a.voice.LiveReplyRoom(ctx, voiceSessionID)
}

// streamVoiceLiveTaskEvents tells Voice Runtime the moment a task or app
// event of the call's Room changed, so it reads them at once instead of
// polling. Each event is only a hint to read live-tasks again.
func (a *App) streamVoiceLiveTaskEvents(c *gin.Context) {
	voiceSessionID := c.Param("voiceSessionId")
	streamCtx, cancelStream := a.streamContext(c.Request.Context())
	defer cancelStream()
	roomID, err := a.liveReplyRoom(streamCtx, voiceSessionID)
	if a.writeVoiceLiveError(c, "resolve live VoiceSession", err) {
		return
	}
	// Subscribe before answering so no change after the reader's next read
	// is missed.
	subscription := a.broker.Subscribe("voicetasks:" + roomID)
	defer subscription.Close()
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)
	writer, ok := a.newSSEWriter(c)
	if !ok {
		a.internalVoiceRuntimeError(c, "stream live Voice task events", errors.New("response writer does not support flushing"))
		return
	}
	defer writer.Close()
	if !writer.writeRaw(": connected\n\n") {
		return
	}
	heartbeat := time.NewTicker(voice.VoiceLiveEventsHeartbeat)
	defer heartbeat.Stop()
	var streamsDoneCh <-chan struct{}
	if a.streamsDone != nil {
		streamsDoneCh = a.streamsDone.Done()
	}
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-streamsDoneCh:
			return
		case <-subscription.Done():
			return
		case <-subscription.Events():
			if !writer.writeRaw("event: changed\ndata: {}\n\n") {
				return
			}
		case <-heartbeat.C:
			if _, err := a.liveReplyRoom(streamCtx, voiceSessionID); err != nil || !writer.writeRaw(": ping\n\n") {
				return
			}
		}
	}
}
