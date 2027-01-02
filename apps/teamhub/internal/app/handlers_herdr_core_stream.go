package app

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

func (a *App) serveHerdrCoreStream(c *gin.Context, claims HerdrCoreAttachTokenClaims) {
	if a.cfg.NodeServicesURL == "" || a.cfg.NodeServicesInternalToken == "" {
		a.writeError(c, http.StatusServiceUnavailable, "HERDR_CORE_UNAVAILABLE", "Node Services PTY relay is unavailable")
		return
	}
	if !a.trackActiveStream() {
		a.writeError(c, http.StatusServiceUnavailable, "DRAINING", "Terminal streaming is shutting down")
		return
	}
	defer a.untrackActiveStream()
	streamCtx, cancelStream := a.streamContext(c.Request.Context())
	defer cancelStream()
	p := currentPrincipal(c)
	watch := a.watchSessionRevocation(p.Token, p.Session.AccountID)
	defer watch.Close()
	if a.herdrCoreWSOptionsOverride == nil && (a.sessions != nil || a.streamSessionChecker != nil) && len(p.Token) > 0 {
		session, code, err := a.validateStreamSession(streamCtx, p.Token)
		if err != nil {
			a.internalError(c, "validate herdr-core stream session", err)
			return
		}
		if code != "" {
			a.writeError(c, http.StatusUnauthorized, code, "session expired")
			return
		}
		if session.ExpiresAt.Valid {
			p.Session.ExpiresAt = session.ExpiresAt
		}
	}
	opts := a.herdrCoreWSOptions(p, watch).withDefaults()
	token, err := SignHerdrCoreAttachToken(claims, a.cfg.NodeServicesInternalToken)
	if err != nil {
		a.internalError(c, "sign herdr-core attach token", err)
		return
	}
	upstreamURL, err := herdrCoreAttachUpstreamURL(a.cfg.NodeServicesURL)
	if err != nil {
		a.internalError(c, "build herdr-core attach URL", err)
		return
	}
	dialer := websocket.Dialer{HandshakeTimeout: 10 * time.Second}
	upstreamHeaders := http.Header{
		"Authorization": []string{"Bearer " + token},
	}
	upstreamConn, upstreamResp, err := dialer.DialContext(streamCtx, upstreamURL, upstreamHeaders)
	if err != nil {
		if upstreamResp != nil {
			_ = upstreamResp.Body.Close()
			switch upstreamResp.StatusCode {
			case http.StatusConflict:
				a.writeError(c, http.StatusConflict, "HERDR_CORE_ATTACH_UNAVAILABLE", "Computer is offline or does not support herdr-core attach")
				return
			case http.StatusUnauthorized, http.StatusForbidden:
				if claims.Events || claims.Conversation {
					a.writeError(c, http.StatusNotImplemented, "HERDR_CORE_UNSUPPORTED", "Relay does not support terminal event streaming")
					return
				}
				a.writeError(c, http.StatusBadGateway, "HERDR_CORE_ATTACH_REJECTED", "Upstream relay rejected attach token")
				return
			}
		}
		a.writeError(c, http.StatusServiceUnavailable, "HERDR_CORE_UNAVAILABLE", "Could not connect to PTY attach relay")
		return
	}
	defer func() { _ = upstreamConn.Close() }()

	if claims.Events {
		a.forwardHerdrCoreEvents(streamCtx, c, upstreamConn, opts)
		return
	}
	if claims.Conversation {
		a.forwardHerdrCoreConversationStream(streamCtx, c, upstreamConn, opts)
		return
	}
	upgrader := websocket.Upgrader{
		ReadBufferSize:  32 * 1024,
		WriteBufferSize: 32 * 1024,
		CheckOrigin:     a.allowHerdrCoreWSOrigin,
	}
	clientConn, err := upgrader.Upgrade(c.Writer, c.Request, nil)
	if err != nil {
		return
	}
	defer func() { _ = clientConn.Close() }()

	proxyWebSocketsWithOptions(streamCtx, clientConn, upstreamConn, opts)
}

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

func (a *App) forwardHerdrCoreEvents(ctx context.Context, c *gin.Context, conn *websocket.Conn, opts wsProxyOptions) {
	token, account := opts.sessionRevoked.Channels()
	checks, stopChecks := opts.sessionTicks()
	defer stopChecks()
	expiry := newStreamExpiryTimer(opts.sessionExpiresAt)
	defer expiry.Stop()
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
		case ev, ok := <-token:
			if !ok {
				token = nil
			}
			if !ok || ev.Kind == realtime.SessionRevokedKind {
				if opts.checkSession == nil || !opts.validateSession(ctx, expiry) {
					return
				}
			}
		case ev, ok := <-account:
			if !ok {
				account = nil
			}
			if !ok || ev.Kind == realtime.SessionRevokedKind {
				if opts.checkSession == nil || !opts.validateSession(ctx, expiry) {
					return
				}
			}
		case <-expiry.C():
			if opts.checkSession == nil || !opts.validateSession(ctx, expiry) {
				return
			}
		case <-checks:
			if !opts.validateSession(ctx, expiry) {
				return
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
