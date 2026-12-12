package app

import (
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

// This stream carries service-only hints. A hint is never a receipt: the
// Agent Service claims queued Runs and reads steers itself, and its periodic
// scan of waiting Runs covers a lost hint.
func (a *App) streamAgentWakes(c *gin.Context) {
	subscription := a.broker.Subscribe(realtime.AgentInboxWakeTopic)
	defer subscription.Close()
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Header("Connection", "keep-alive")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)
	writer, ok := a.newSSEWriter(c)
	if !ok {
		a.internalError(c, "stream Agent wakes", fmt.Errorf("response writer does not support flushing"))
		return
	}
	defer writer.Close()
	if !writeServiceWakeEvent(writer, "reconcile", struct{}{}) {
		return
	}
	heartbeatInterval := a.cfg.SSEHeartbeatInterval
	if heartbeatInterval <= 0 {
		heartbeatInterval = 15 * time.Second
	}
	heartbeat := time.NewTicker(heartbeatInterval)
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
		case wake := <-subscription.Events():
			if !writeAgentWake(writer, wake) {
				return
			}
		case <-heartbeat.C:
			if !writer.writeRaw(": heartbeat\n\n") {
				return
			}
		}
	}
}

// writeAgentWake writes one hint; it reports false once the stream is gone.
func writeAgentWake(writer *sseWriter, wake realtime.Event) bool {
	switch {
	case wake.Kind == realtime.ReconcileKind:
		return writeServiceWakeEvent(writer, "reconcile", struct{}{})
	case wake.Kind == realtime.TaskClaimableKind:
		return writeServiceWakeEvent(writer, wake.Kind, struct{}{})
	case wake.ContextKey == "":
		return true
	case wake.Kind == "context.changed":
		return writeServiceWakeEvent(writer, wake.Kind, struct {
			ContextKey    string `json:"context_key"`
			StateRevision string `json:"state_revision"`
		}{wake.ContextKey, strconv.FormatInt(wake.Revision, 10)})
	case wake.Kind == realtime.ContextPrepareKind, wake.Kind == realtime.RunQueuedKind, wake.Kind == realtime.RunSteeredKind, wake.Kind == realtime.TaskProgressKind:
		return writeServiceWakeEvent(writer, wake.Kind, struct {
			ContextKey string `json:"context_key"`
		}{wake.ContextKey})
	default:
		return true
	}
}

// Shared by service-only wake streams; payloads never contain product content.
func writeServiceWakeEvent(writer *sseWriter, event string, payload any) bool {
	return writer.writeEvent(event, "", payload)
}
