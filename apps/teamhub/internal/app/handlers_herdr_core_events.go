package app

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

func (a *App) streamHerdrCoreEvents(c *gin.Context) {
	tenant, owner, computer, ok := a.herdrCoreComputerOwner(c)
	if !ok {
		return
	}
	// No address: an older gateway/daemon must reject the request rather than attaching a PTY.
	a.serveHerdrCoreStream(c, HerdrCoreAttachTokenClaims{
		V: 1, Events: true, Observe: true, Cols: 1, Rows: 1,
		SessionID: ids.New("hcs"), TenantID: tenant, OwnerActorID: owner, ComputerID: computer,
		Exp: time.Now().Add(herdrCoreAttachTokenTTL).Unix(),
	})
}

type herdrCoreEventFrame struct {
	Type string          `json:"type"`
	Code string          `json:"code"`
	Data json.RawMessage `json:"data"`
}

func (a *App) forwardHerdrCoreEvents(c *gin.Context, ctx context.Context, conn *websocket.Conn) {
	p := currentPrincipal(c)
	watch := a.watchSessionRevocation(p.Token, p.Session.AccountID)
	defer watch.Close()
	token, account := watch.Channels()
	opts := a.herdrCoreWSOptions(p, watch).withDefaults()
	checks := time.NewTicker(opts.sessionCheckInterval)
	defer checks.Stop()
	var expiry <-chan time.Time
	if !opts.sessionExpiresAt.IsZero() {
		timer := time.NewTimer(time.Until(opts.sessionExpiresAt))
		defer timer.Stop()
		expiry = timer.C
	}
	writer, ok := a.newSSEWriter(c)
	if !ok {
		a.writeError(c, http.StatusServiceUnavailable, "HERDR_CORE_UNAVAILABLE", "Streaming is unavailable")
		return
	}
	defer writer.Close()
	frames := make(chan herdrCoreEventFrame)
	readCtx, stop := context.WithCancel(ctx)
	defer stop()
	conn.SetReadLimit(herdrCoreMaxWSFrameBytes)
	go func() {
		defer close(frames)
		for {
			var frame herdrCoreEventFrame
			_ = conn.SetReadDeadline(time.Now().Add(40 * time.Second))
			if err := conn.ReadJSON(&frame); err != nil {
				return
			}
			select {
			case frames <- frame:
			case <-readCtx.Done():
				return
			}
		}
	}()
	started := false
	for {
		select {
		case <-ctx.Done():
			return
		case <-token:
			return
		case <-account:
			return
		case <-expiry:
			return
		case <-checks.C:
			if opts.checkSession != nil {
				checkCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
				_, valid, err := opts.checkSession(checkCtx)
				cancel()
				if err != nil || !valid {
					return
				}
			}
		case frame, open := <-frames:
			if !started {
				if !open || frame.Type != "snapshot" || len(frame.Data) == 0 {
					switch frame.Code {
					case "INVALID_ARGUMENTS", "UNSUPPORTED", "HERDR_CORE_UNSUPPORTED":
						a.writeError(c, http.StatusNotImplemented, "HERDR_CORE_UNSUPPORTED", "Computer does not support terminal events")
					default:
						a.writeError(c, http.StatusServiceUnavailable, "HERDR_CORE_UNAVAILABLE", "Terminal events unavailable")
					}
					return
				}
				c.Header("Content-Type", "text/event-stream")
				c.Header("Cache-Control", "no-store, no-transform")
				c.Header("X-Accel-Buffering", "no")
				started = true
			}
			switch frame.Type {
			case "snapshot", "event", "missed", "heartbeat":
				if !writer.writeEvent(frame.Type, "", frame.Data) {
					return
				}
			default:
				return
			}
		}
	}
}
