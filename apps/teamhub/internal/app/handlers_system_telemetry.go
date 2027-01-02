package app

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const systemTelemetryStreamInterval = 1500 * time.Millisecond

func (a *App) systemTelemetryInterval() time.Duration {
	if a != nil && a.systemTelemetryIntervalOverride > 0 {
		return a.systemTelemetryIntervalOverride
	}
	return systemTelemetryStreamInterval
}

var systemTelemetryErrorMessages = map[httpapi.SystemTelemetryErrorCode]string{
	httpapi.SystemTelemetryErrorCodeLocalComputerOffline: "Local Computer is offline",
	httpapi.SystemTelemetryErrorCodeUnsupported:          "Upgrade Local Computer to view live system telemetry",
	httpapi.SystemTelemetryErrorCodeFailed:               "Could not read system telemetry from this Computer",
	httpapi.SystemTelemetryErrorCodeTimeout:              "The Computer did not answer the telemetry probe in time",
	httpapi.SystemTelemetryErrorCodeServiceUnavailable:   "System telemetry is unavailable",
}

var systemTelemetryErrorStatuses = map[httpapi.SystemTelemetryErrorCode]int{
	httpapi.SystemTelemetryErrorCodeLocalComputerOffline: http.StatusServiceUnavailable,
	httpapi.SystemTelemetryErrorCodeUnsupported:          http.StatusConflict,
	httpapi.SystemTelemetryErrorCodeFailed:               http.StatusBadGateway,
	httpapi.SystemTelemetryErrorCodeTimeout:              http.StatusGatewayTimeout,
	httpapi.SystemTelemetryErrorCodeServiceUnavailable:   http.StatusServiceUnavailable,
}

// getLocalComputerSystemTelemetry returns one live hardware and LLM inference
// telemetry view for a Local Computer. Offline, non-owner, and older-daemon
// states return structured views cleanly so Settings > System renders honest UI.
func (a *App) getLocalComputerSystemTelemetry(c *gin.Context) {
	computer, viewerID, ok := a.systemTelemetryComputer(c)
	if !ok {
		return
	}
	view, err := a.sampleSystemTelemetryView(c.Request.Context(), computer, viewerID)
	if err != nil {
		a.writeSystemTelemetryFailure(c, computer.ComputerID, err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

// streamLocalComputerSystemTelemetry streams periodic live telemetry views over
// SSE for as long as the viewer keeps Settings > System open.
func (a *App) streamLocalComputerSystemTelemetry(c *gin.Context) {
	computer, viewerID, ok := a.systemTelemetryComputer(c)
	if !ok {
		return
	}
	principal := currentPrincipal(c)
	sessionWatch := a.watchSessionRevocation(principal.Token, principal.Session.AccountID)
	defer sessionWatch.Close()
	tokenRevokedCh, accountRevokedCh := sessionWatch.Channels()
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Header("Connection", "keep-alive")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)
	writer, ok := a.newSSEWriter(c)
	if !ok {
		a.internalError(c, "stream system telemetry", errors.New("response writer does not support flushing"))
		return
	}
	defer writer.Close()
	if !writer.writeRaw(": connected\n\n") {
		return
	}
	expiry := time.NewTimer(max(time.Millisecond, time.Until(principal.Session.ExpiresAt.Time)))
	defer expiry.Stop()
	if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
		return
	}
	streamCtx, cancelStream := a.streamContext(c.Request.Context())
	defer cancelStream()

	deltaState := &telemetryStreamDeltaState{}
	writeFrame := func(ctx context.Context) bool {
		// Refresh Computer online state from store on every tick so reconnects show immediately.
		current, err := a.getLocalComputerForStream(ctx, computer.ComputerID)
		if err != nil || current.Owner.TenantID != computer.Owner.TenantID || current.Status == "removed" {
			return false
		}
		view, err := a.sampleSystemTelemetryView(ctx, current, viewerID)
		if err != nil {
			if ctx.Err() != nil {
				return false
			}
			// Transient probe errors emit an online=true, telemetry=nil heartbeat frame rather than tearing down the SSE stream.
			view = httpapi.SystemTelemetryView{
				ComputerId:    current.ComputerID,
				DisplayName:   current.DisplayName,
				ViewerIsOwner: current.Owner.OwnerActorID == viewerID,
				Online:        localComputerOnline(current.Status, current.LastSeenAt, time.Now()),
				Supported:     true,
			}
		}
		if view.Telemetry != nil {
			deltaState.apply(view.Telemetry)
		}
		return writer.writeEvent("telemetry", "", view)
	}

	if !writeFrame(streamCtx) {
		return
	}

	ticker := time.NewTicker(a.systemTelemetryInterval())
	defer ticker.Stop()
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
		case <-expiry.C:
			if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
				return
			}
		case ev, ok := <-tokenRevokedCh:
			if !ok {
				tokenRevokedCh = nil
			}
			if !ok || ev.Kind == realtime.SessionRevokedKind {
				if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
					return
				}
			}
		case ev, ok := <-accountRevokedCh:
			if !ok {
				accountRevokedCh = nil
			}
			if !ok || ev.Kind == realtime.SessionRevokedKind {
				if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
					return
				}
			}
		case <-ticker.C:
			if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
				return
			}
			if !writeFrame(streamCtx) {
				return
			}
		}
	}
}

func (a *App) getLocalComputerForStream(ctx context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
	if a.localComputerGetter != nil {
		return a.localComputerGetter(ctx, computerID)
	}
	return a.agentRuntimeState.GetLocalComputer(ctx, computerID)
}

func (a *App) systemTelemetryComputer(c *gin.Context) (agentruntimestate.LocalComputer, string, bool) {
	tenantID, computerID := c.Param("tenantId"), c.Param("computerId")
	viewerID, ok := a.spaceHuman(c, tenantID)
	if !ok {
		return agentruntimestate.LocalComputer{}, "", false
	}
	if a.agentRuntimeState == nil && a.localComputerGetter == nil {
		a.writeSystemTelemetryError(c, httpapi.SystemTelemetryErrorCodeServiceUnavailable)
		return agentruntimestate.LocalComputer{}, "", false
	}
	computer, err := a.getLocalComputerForStream(c.Request.Context(), computerID)
	switch {
	case safeErrorIs(err, agentruntimestate.ErrNotFound), safeErrorIs(err, agentruntimestate.ErrInvalid),
		err == nil && (computer.Owner.TenantID != tenantID || computer.Status == "removed"):
		a.writeError(c, http.StatusNotFound, "LOCAL_COMPUTER_NOT_FOUND", "Local Computer was not found")
		return agentruntimestate.LocalComputer{}, "", false
	case err != nil:
		a.internalError(c, "read Local Computer for system telemetry", err)
		return agentruntimestate.LocalComputer{}, "", false
	}
	return computer, viewerID, true
}

func (a *App) sampleSystemTelemetryView(ctx context.Context, computer agentruntimestate.LocalComputer, viewerID string) (httpapi.SystemTelemetryView, error) {
	view := httpapi.SystemTelemetryView{
		ComputerId:    computer.ComputerID,
		DisplayName:   computer.DisplayName,
		ViewerIsOwner: computer.Owner.OwnerActorID == viewerID,
		Online:        localComputerOnline(computer.Status, computer.LastSeenAt, time.Now()),
		Supported:     true,
	}
	if !view.ViewerIsOwner || !view.Online {
		return view, nil
	}
	management, ok := a.localComputers.(roomagent.SystemTelemetryManagement)
	if !ok {
		return httpapi.SystemTelemetryView{}, &roomagent.SystemTelemetryError{Code: string(httpapi.SystemTelemetryErrorCodeServiceUnavailable)}
	}
	snapshot, err := management.LocalComputerSystemTelemetry(ctx, roomagent.SystemTelemetryTarget{
		TenantID:     computer.Owner.TenantID,
		OwnerActorID: computer.Owner.OwnerActorID,
		ComputerID:   computer.ComputerID,
	})
	switch {
	case safeErrorIsUnmixed(err, roomagent.ErrLocalComputerOffline):
		view.Online = false
		return view, nil
	case err != nil:
		if refusal, ok := safeErrorAsUnmixed[*roomagent.SystemTelemetryError](err); ok && refusal.Code == "SYSTEM_TELEMETRY_UNSUPPORTED" {
			view.Supported = false
			return view, nil
		}
		return httpapi.SystemTelemetryView{}, err
	}
	public, err := convertJSON[httpapi.SystemTelemetrySnapshot](snapshot)
	if err != nil {
		return httpapi.SystemTelemetryView{}, err
	}
	view.Telemetry = &public
	return view, nil
}

func (a *App) writeSystemTelemetryFailure(c *gin.Context, computerID string, err error) {
	var reqCtx context.Context
	if c.Request != nil {
		reqCtx = c.Request.Context()
	}
	// A client disconnect is expected only if the HTTP request itself was
	// canceled and every error cause is cancellation (including WithCancelCause
	// causes such as mobilegateway stream resets). Keep upstream/internal
	// cancellations on live requests, deadlines, and mixed failures visible.
	if isRequestCanceledError(reqCtx, err) {
		a.log().Info("system_telemetry.canceled",
			"request_id", c.GetString("request_id"),
			"computer_id", computerID,
			"outcome", "request_canceled")
		c.Set("request_canceled", true)
		c.Abort()
		return
	}
	switch {
	case isRequestDeadlineError(reqCtx, err):
		a.log().Warn("system_telemetry.timeout", "computer_id", computerID)
		a.writeSystemTelemetryError(c, httpapi.SystemTelemetryErrorCodeTimeout)
	default:
		if refusal, ok := safeErrorAsUnmixed[*roomagent.SystemTelemetryError](err); ok {
			switch refusal.Code {
			case "SYSTEM_TELEMETRY_TIMEOUT", "SYSTEM_TELEMETRY_EXPIRED":
				a.writeSystemTelemetryError(c, httpapi.SystemTelemetryErrorCodeTimeout)
			case "SYSTEM_TELEMETRY_UNSUPPORTED":
				a.writeSystemTelemetryError(c, httpapi.SystemTelemetryErrorCodeUnsupported)
			case string(httpapi.SystemTelemetryErrorCodeServiceUnavailable):
				a.writeSystemTelemetryError(c, httpapi.SystemTelemetryErrorCodeServiceUnavailable)
			default:
				a.log().Warn("system_telemetry.refused", "computer_id", computerID, "refusal_code", refusal.Code)
				a.writeSystemTelemetryError(c, httpapi.SystemTelemetryErrorCodeFailed)
			}
			return
		}
		a.log().Warn("system_telemetry.failed", "computer_id", computerID, "error", safeErrorLogValue(err))
		a.writeSystemTelemetryError(c, httpapi.SystemTelemetryErrorCodeFailed)
	}
}

func (a *App) writeSystemTelemetryError(c *gin.Context, code httpapi.SystemTelemetryErrorCode) {
	status, found := systemTelemetryErrorStatuses[code]
	if !found {
		status = http.StatusBadGateway
	}
	a.writeError(c, status, string(code), systemTelemetryErrorMessages[code])
}

type telemetryStreamDeltaState struct {
	initialSent   bool
	lastHistoryTs int64
	seenEventIDs  map[string]struct{}
	seenEventOrd  []string
}

func (s *telemetryStreamDeltaState) apply(snap *httpapi.SystemTelemetrySnapshot) {
	if s == nil || snap == nil {
		return
	}
	if s.seenEventIDs == nil {
		s.seenEventIDs = make(map[string]struct{}, 64)
	}
	if !s.initialSent {
		s.initialSent = true
		if snap.History != nil {
			for _, item := range *snap.History {
				if item.TimestampMs > s.lastHistoryTs {
					s.lastHistoryTs = item.TimestampMs
				}
			}
		}
		if snap.Events != nil {
			for _, ev := range *snap.Events {
				s.rememberEventID(ev.Id)
			}
		}
		deltaFalse := false
		snap.HistoryDelta = &deltaFalse
		snap.EventsDelta = &deltaFalse
		return
	}

	deltaTrue := true
	if snap.History != nil {
		deltaHistory := make([]httpapi.SystemTelemetryHistorySample, 0, 2)
		for _, item := range *snap.History {
			if item.TimestampMs > s.lastHistoryTs {
				deltaHistory = append(deltaHistory, item)
				s.lastHistoryTs = item.TimestampMs
			}
		}
		snap.History = &deltaHistory
		snap.HistoryDelta = &deltaTrue
	}
	if snap.Events != nil {
		deltaEvents := make([]httpapi.SystemTelemetryEvent, 0, 2)
		for _, ev := range *snap.Events {
			if _, seen := s.seenEventIDs[ev.Id]; !seen {
				deltaEvents = append(deltaEvents, ev)
				s.rememberEventID(ev.Id)
			}
		}
		snap.Events = &deltaEvents
		snap.EventsDelta = &deltaTrue
	}
}

func (s *telemetryStreamDeltaState) rememberEventID(id string) {
	if id == "" {
		return
	}
	if _, exists := s.seenEventIDs[id]; exists {
		return
	}
	s.seenEventIDs[id] = struct{}{}
	s.seenEventOrd = append(s.seenEventOrd, id)
	if len(s.seenEventOrd) > 256 {
		oldest := s.seenEventOrd[0]
		s.seenEventOrd = s.seenEventOrd[1:]
		delete(s.seenEventIDs, oldest)
	}
}
