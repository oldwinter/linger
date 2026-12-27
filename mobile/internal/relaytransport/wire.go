package relaytransport

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// WebSocket close codes shared by apps/relay and mobilegateway (docs/mobile.md).
const (
	CloseNormal      = 1000
	CloseProtocol    = 4400
	CloseRefused     = 4403
	CloseHostOffline = 4404
	CloseHostSilent  = 4408
	CloseTooLarge    = 4413
	CloseRateLimited = 4429
)

// Wire abstracts a binary message transport carrying one Noise_XK session
// (either a direct LAN/Tailscale WebSocket or an apps/relay data WebSocket).
type Wire interface {
	Read(ctx context.Context) ([]byte, error)
	Write(ctx context.Context, message []byte) error
	Close(code int, reason string)
}

// CloseError reports a peer-initiated WebSocket close with code and reason.
type CloseError struct {
	Code   int
	Reason string
}

// Error formats the WebSocket close error.
func (e *CloseError) Error() string {
	if e == nil {
		return ""
	}
	if e.Reason != "" {
		return fmt.Sprintf("relay wire closed (%d): %s", e.Code, e.Reason)
	}
	return fmt.Sprintf("relay wire closed (%d)", e.Code)
}

// AsCloseError extracts a CloseError (from either CloseError or gorilla's
// *websocket.CloseError) when present in err's chain.
func AsCloseError(err error) (*CloseError, bool) {
	if err == nil {
		return nil, false
	}
	var ce *CloseError
	if errors.As(err, &ce) {
		return ce, true
	}
	var wsErr *websocket.CloseError
	if errors.As(err, &wsErr) {
		return &CloseError{Code: wsErr.Code, Reason: wsErr.Text}, true
	}
	return nil, false
}

// ConnectURL resolves a base relay or direct LAN URL and hostID into the full
// WebSocket endpoint `/v1/connect/<host_id>`.
func ConnectURL(baseURL, hostID string) (string, error) {
	trimmed := strings.TrimSpace(baseURL)
	if trimmed == "" {
		return "", errors.New("endpoint URL is empty")
	}
	if hostID == "" {
		return "", errors.New("host ID is empty")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("parse endpoint URL: %w", err)
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	case "ws", "wss":
		parsed.Scheme = strings.ToLower(parsed.Scheme)
	default:
		return "", fmt.Errorf("unsupported endpoint scheme %q", parsed.Scheme)
	}
	if parsed.Host == "" {
		return "", errors.New("endpoint URL is missing host")
	}
	suffix := "/v1/connect/" + url.PathEscape(hostID)
	cleanPath := strings.TrimRight(parsed.Path, "/")
	if !strings.HasSuffix(cleanPath, suffix) {
		parsed.Path = cleanPath + suffix
	}
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String(), nil
}

// WSWire adapts a gorilla/websocket connection to Wire.
type WSWire struct {
	conn          *websocket.Conn
	writeMu       sync.Mutex
	closeOnce     sync.Once
	peerCloseErr  atomic.Pointer[CloseError]
	peerCloseSeen chan struct{}
	peerCloseOnce sync.Once
}

// NewWSWire wraps an open gorilla/websocket connection with RelayMaxMessage
// enforced as its read limit and a CloseHandler wrapper that records peer
// WebSocket Close frames (e.g. 4403 PHONE_REMOVED / PHONE_UNKNOWN) before any
// Close-ack write runs.
func NewWSWire(conn *websocket.Conn) *WSWire {
	conn.SetReadLimit(RelayMaxMessage)
	w := &WSWire{
		conn:          conn,
		peerCloseSeen: make(chan struct{}),
	}
	w.SetCloseHandler(conn.CloseHandler())
	return w
}

// SetCloseHandler installs a WebSocket Close control frame handler on the
// underlying connection while preserving immediate peer close-frame recording
// before h executes.
func (w *WSWire) SetCloseHandler(h func(code int, text string) error) {
	if w == nil || w.conn == nil {
		return
	}
	if h == nil {
		h = func(code int, text string) error {
			message := websocket.FormatCloseMessage(code, "")
			_ = w.conn.WriteControl(websocket.CloseMessage, message, time.Now().Add(time.Second))
			return nil
		}
	}
	w.conn.SetCloseHandler(func(code int, text string) error {
		w.recordPeerClose(code, text)
		return h(code, text)
	})
}

func (w *WSWire) recordPeerClose(code int, text string) {
	if w == nil {
		return
	}
	w.peerCloseOnce.Do(func() {
		w.peerCloseErr.Store(&CloseError{Code: code, Reason: text})
		if w.peerCloseSeen != nil {
			close(w.peerCloseSeen)
		}
	})
}

// PeerCloseErr returns the peer-initiated WebSocket CloseError as soon as the
// Close control frame arrives (before any Close-ack handler finishes), or nil.
func (w *WSWire) PeerCloseErr() error {
	if w == nil {
		return nil
	}
	if ce := w.peerCloseErr.Load(); ce != nil {
		return ce
	}
	return nil
}

// PeerCloseSeen returns a channel that is closed the instant a peer WebSocket
// Close control frame is recorded.
func (w *WSWire) PeerCloseSeen() <-chan struct{} {
	if w == nil {
		return nil
	}
	return w.peerCloseSeen
}

// DialWS dials `/v1/connect/<host_id>` on baseURL with TLS >= 1.2 enforced
// and wraps it as a WSWire.
func DialWS(ctx context.Context, baseURL, hostID string, dialer *websocket.Dialer) (*WSWire, error) {
	return DialWSWithPins(ctx, baseURL, hostID, dialer, nil)
}

// DialWSWithPins dials `/v1/connect/<host_id>` on baseURL with TLS >= 1.2 and
// optional constant-time leaf SPKI pinning (primary + backup dual pins).
// When spkiPins is non-empty, plaintext ws:// endpoints are rejected.
func DialWSWithPins(ctx context.Context, baseURL, hostID string, dialer *websocket.Dialer, spkiPins []string) (*WSWire, error) {
	target, err := ConnectURL(baseURL, hostID)
	if err != nil {
		return nil, err
	}
	effectiveDialer, err := dialerForRelay(dialer, target, spkiPins)
	if err != nil {
		return nil, err
	}
	conn, resp, err := effectiveDialer.DialContext(ctx, target, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		return nil, err
	}
	return NewWSWire(conn), nil
}

// Read blocks until the next binary WebSocket frame arrives or ctx expires.
func (w *WSWire) Read(ctx context.Context) ([]byte, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	_ = w.conn.SetReadDeadline(time.Time{})
	afterDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(afterDone)
		_ = w.conn.SetReadDeadline(time.Now())
	})
	defer func() {
		if !stop() {
			<-afterDone
		}
	}()
	for {
		kind, msg, err := w.conn.ReadMessage()
		if err != nil {
			var wsErr *websocket.CloseError
			if errors.As(err, &wsErr) {
				w.recordPeerClose(wsErr.Code, wsErr.Text)
				return nil, &CloseError{Code: wsErr.Code, Reason: wsErr.Text}
			}
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			return nil, err
		}
		if kind == websocket.BinaryMessage {
			return msg, nil
		}
	}
}

// Write transmits one binary WebSocket message safely under writeMu.
func (w *WSWire) Write(ctx context.Context, message []byte) error {
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	_, hasDeadline := ctx.Deadline()
	if d, ok := ctx.Deadline(); ok {
		_ = w.conn.SetWriteDeadline(d)
	} else {
		_ = w.conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
	}
	afterDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(afterDone)
		if nc := w.conn.NetConn(); nc != nil {
			_ = nc.SetWriteDeadline(time.Now())
		}
	})
	defer func() {
		if !stop() {
			<-afterDone
		}
	}()
	if err := w.conn.WriteMessage(websocket.BinaryMessage, message); err != nil {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		var netErr net.Error
		if hasDeadline && errors.As(err, &netErr) && netErr.Timeout() {
			return context.DeadlineExceeded
		}
		return err
	}
	return nil
}

// Close sends a WebSocket close control frame once and closes the socket.
func (w *WSWire) Close(code int, reason string) {
	w.closeOnce.Do(func() {
		_ = w.conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(code, reason),
			time.Now().Add(time.Second),
		)
		_ = w.conn.Close()
	})
}
