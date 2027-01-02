package herdr

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 6455 Sec-WebSocket-Accept mandates SHA-1
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

const (
	wsOpContinuation    = 0x0
	wsOpText            = 0x1
	wsOpBinary          = 0x2
	wsOpClose           = 0x8
	wsOpPing            = 0x9
	wsOpPong            = 0xA
	wsMaxFrameBytes     = 4 << 20
	wsMagicGUID         = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	wsWriteTimeout      = 10 * time.Second
	wsCloseWriteTimeout = 50 * time.Millisecond
)

// wsUpgradeError captures a non-101 HTTP response during WebSocket handshake so
// AttachClient can distinguish unsupported/unavailable endpoints and fall back to polling.
type wsUpgradeError struct {
	StatusCode int
	Status     string
}

func (e *wsUpgradeError) Error() string {
	return fmt.Sprintf("herdr ws upgrade rejected: HTTP %d (%s)", e.StatusCode, e.Status)
}

type wsConn struct {
	raw          net.Conn
	br           *bufio.Reader
	writeMu      sync.Mutex
	closed       atomic.Bool
	writeTimeout time.Duration
}

func dialWebSocket(ctx context.Context, rawURL string, ac *api.Client) (*wsConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}
	if strings.EqualFold(u.Hostname(), "mobile.invalid") || (ac != nil && (ac.Mode() == api.AuthModeRelay || ac.IsRelayEncrypted())) {
		return nil, &wsUpgradeError{
			StatusCode: http.StatusNotImplemented,
			Status:     "501 Relay transport does not support raw WebSocket attach",
		}
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "ws" && scheme != "wss" {
		return nil, fmt.Errorf("herdr ws: unsupported scheme %q", u.Scheme)
	}
	if scheme == "ws" && (ac == nil || !ac.AllowPlainHTTP()) {
		return nil, api.ErrPlainHTTPDisallowed
	}

	hostPort := u.Host
	if u.Port() == "" {
		if scheme == "wss" {
			hostPort = net.JoinHostPort(u.Hostname(), "443")
		} else {
			hostPort = net.JoinHostPort(u.Hostname(), "80")
		}
	}

	dialer := &net.Dialer{Timeout: 10 * time.Second}
	var conn net.Conn
	if scheme == "wss" {
		tlsCfg := &tls.Config{
			MinVersion: tls.VersionTLS12,
			ServerName: u.Hostname(),
		}
		if ac != nil && ac.TLSFingerprint() != "" {
			tlsCfg.MinVersion = tls.VersionTLS13
			tlsCfg.InsecureSkipVerify = true //nolint:gosec // Enforced via VerifyPeerCertificate SPKI pin
			tlsCfg.VerifyPeerCertificate = api.VerifySPKIPin(ac.TLSFingerprint())
		}
		tlsDialer := &tls.Dialer{NetDialer: dialer, Config: tlsCfg}
		conn, err = tlsDialer.DialContext(ctx, "tcp", hostPort)
	} else {
		conn, err = dialer.DialContext(ctx, "tcp", hostPort)
	}
	if err != nil {
		return nil, err
	}

	// Ensure context cancellation immediately aborts blocked handshake I/O (including http.ReadResponse).
	stopCancel := context.AfterFunc(ctx, func() {
		_ = closeRawConn(conn, false)
	})
	defer stopCancel()

	deadline, ok := ctx.Deadline()
	if !ok {
		deadline = time.Now().Add(10 * time.Second)
	}
	_ = conn.SetDeadline(deadline)

	var keyBytes [16]byte
	if _, err := rand.Read(keyBytes[:]); err != nil {
		_ = closeRawConn(conn, false)
		return nil, err
	}
	secKey := base64.StdEncoding.EncodeToString(keyBytes[:])

	reqURI := u.RequestURI()
	var reqBuf strings.Builder
	reqBuf.WriteString("GET " + reqURI + " HTTP/1.1\r\n")
	reqBuf.WriteString("Host: " + u.Host + "\r\n")
	reqBuf.WriteString("Upgrade: websocket\r\n")
	reqBuf.WriteString("Connection: Upgrade\r\n")
	reqBuf.WriteString("Sec-WebSocket-Key: " + secKey + "\r\n")
	reqBuf.WriteString("Sec-WebSocket-Version: 13\r\n")
	reqBuf.WriteString("User-Agent: " + api.UserAgent + "\r\n")
	// Deliberately omit Origin and Sec-Fetch-Site so Companion Gateway CSRF checks pass.
	if ac != nil && ac.Token() != "" {
		switch ac.Mode() {
		case api.AuthModeCompanion:
			reqBuf.WriteString("Authorization: Bearer " + ac.Token() + "\r\n")
		case api.AuthModeDirect:
			reqBuf.WriteString("Cookie: " + api.SessionCookieName + "=" + ac.Token() + "\r\n")
		}
	}
	reqBuf.WriteString("\r\n")

	if _, err := io.WriteString(conn, reqBuf.String()); err != nil {
		_ = closeRawConn(conn, false)
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, err
	}

	br := bufio.NewReaderSize(conn, 32*1024)
	reqStub := &http.Request{Method: http.MethodGet}
	resp, err := http.ReadResponse(br, reqStub)
	if err != nil {
		_ = closeRawConn(conn, false)
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols {
		_ = closeRawConn(conn, false)
		return nil, &wsUpgradeError{StatusCode: resp.StatusCode, Status: resp.Status}
	}

	expectedAccept := computeWebSocketAccept(secKey)
	if strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")) != expectedAccept {
		_ = closeRawConn(conn, false)
		return nil, errors.New("herdr ws: invalid Sec-WebSocket-Accept header")
	}

	// Disarm handshake cancellation hook before clearing deadline; if ctx fired concurrently,
	// fail cleanly rather than returning a closing socket.
	if !stopCancel() {
		_ = closeRawConn(conn, false)
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, ctxErr
		}
		return nil, net.ErrClosed
	}

	// Clear handshake deadline for long-lived streaming reads.
	_ = conn.SetDeadline(time.Time{})
	return &wsConn{raw: conn, br: br}, nil
}

func computeWebSocketAccept(key string) string {
	h := sha1.New() //nolint:gosec // RFC 6455 handshake requires SHA-1
	_, _ = io.WriteString(h, key+wsMagicGUID)
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

func (w *wsConn) WriteFrame(opcode byte, payload []byte) error {
	if w.closed.Load() {
		return net.ErrClosed
	}

	n := len(payload)
	hdrLen := 2 + 4
	switch {
	case n < 126:
	case n <= 0xFFFF:
		hdrLen = 4 + 4
	default:
		hdrLen = 10 + 4
	}

	// Build header + masked payload into a single buffer outside writeMu to halve
	// write syscalls and avoid holding the lock across random masking.
	frame := make([]byte, hdrLen+n)
	frame[0] = 0x80 | (opcode & 0x0f)
	idx := 2
	switch {
	case n < 126:
		frame[1] = 0x80 | byte(n)
	case n <= 0xFFFF:
		frame[1] = 0x80 | 126
		binary.BigEndian.PutUint16(frame[2:4], uint16(n))
		idx = 4
	default:
		frame[1] = 0x80 | 127
		binary.BigEndian.PutUint64(frame[2:10], uint64(n))
		idx = 10
	}

	var maskKey [4]byte
	if _, err := rand.Read(maskKey[:]); err != nil {
		return err
	}
	copy(frame[idx:idx+4], maskKey[:])
	dst := frame[hdrLen:]
	for i := 0; i < n; i++ {
		dst[i] = payload[i] ^ maskKey[i%4]
	}

	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	if w.closed.Load() {
		return net.ErrClosed
	}

	timeout := w.writeTimeout
	if timeout <= 0 {
		timeout = wsWriteTimeout
	}
	_ = w.raw.SetWriteDeadline(time.Now().Add(timeout))
	// Re-check closed after setting deadline so a concurrent Close() expiring the
	// write deadline cannot be overwritten before raw.Write starts.
	if w.closed.Load() {
		_ = w.raw.SetWriteDeadline(time.Now())
		return net.ErrClosed
	}
	nWritten, err := w.raw.Write(frame)
	if err == nil && nWritten != len(frame) {
		err = io.ErrShortWrite
	}
	if err != nil {
		// A failed or partial write can leave the WebSocket byte stream
		// mid-frame. Poison and close the underlying connection so no later
		// WriteFrame can emit bytes onto a desynchronized wire stream.
		_ = w.raw.SetWriteDeadline(time.Now())
		_ = w.raw.SetReadDeadline(time.Now())
		_ = closeRawConn(w.raw, false)
		w.closed.Store(true)
		return err
	}
	// Clear the per-write deadline on success so a stale expired deadline never
	// breaks idle TLS 1.3 control writes (such as KeyUpdate) on subsequent reads.
	if !w.closed.Load() {
		_ = w.raw.SetWriteDeadline(time.Time{})
		if w.closed.Load() {
			_ = w.raw.SetWriteDeadline(time.Now())
		}
	}
	return nil
}

func (w *wsConn) WriteText(payload []byte) error {
	return w.WriteFrame(wsOpText, payload)
}

func (w *wsConn) WriteBinary(payload []byte) error {
	return w.WriteFrame(wsOpBinary, payload)
}

func (w *wsConn) ReadMessage() (byte, []byte, error) {
	var msgOp byte
	var assembled []byte
	for {
		fin, op, payload, err := w.readFrame()
		if err != nil {
			return 0, nil, err
		}
		switch op {
		case wsOpPing:
			_ = w.WriteFrame(wsOpPong, payload)
			continue
		case wsOpPong:
			continue
		case wsOpClose:
			return wsOpClose, payload, io.EOF
		case wsOpText, wsOpBinary:
			msgOp = op
			assembled = append(assembled[:0], payload...)
			if fin {
				return msgOp, assembled, nil
			}
		case wsOpContinuation:
			if msgOp == 0 {
				return 0, nil, errors.New("herdr ws: unexpected continuation frame")
			}
			if len(assembled)+len(payload) > wsMaxFrameBytes {
				return 0, nil, errors.New("herdr ws: message exceeds limit")
			}
			assembled = append(assembled, payload...)
			if fin {
				return msgOp, assembled, nil
			}
		}
	}
}

func (w *wsConn) readFrame() (bool, byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(w.br, hdr[:]); err != nil {
		return false, 0, nil, err
	}
	fin := (hdr[0] & 0x80) != 0
	op := hdr[0] & 0x0f
	masked := (hdr[1] & 0x80) != 0
	length := uint64(hdr[1] & 0x7f)

	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(w.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(w.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	if length > wsMaxFrameBytes {
		return false, 0, nil, errors.New("herdr ws: frame exceeds limit")
	}

	var maskKey [4]byte
	if masked {
		if _, err := io.ReadFull(w.br, maskKey[:]); err != nil {
			return false, 0, nil, err
		}
	}

	payload := make([]byte, int(length))
	if length > 0 {
		if _, err := io.ReadFull(w.br, payload); err != nil {
			return false, 0, nil, err
		}
	}
	if masked {
		for i := range payload {
			payload[i] ^= maskKey[i%4]
		}
	}
	return fin, op, payload, nil
}

func underlyingTLSConn(c net.Conn) *tls.Conn {
	type netConnUnwrapper interface {
		NetConn() net.Conn
	}
	for c != nil {
		if tc, ok := c.(*tls.Conn); ok {
			return tc
		}
		u, ok := c.(netConnUnwrapper)
		if !ok {
			return nil
		}
		next := u.NetConn()
		if next == c {
			return nil
		}
		c = next
	}
	return nil
}

func closeRawConn(raw net.Conn, graceful bool) error {
	if raw == nil {
		return nil
	}
	tc := underlyingTLSConn(raw)
	if tc == nil {
		return raw.Close()
	}
	nc := tc.NetConn()
	if !graceful {
		// Close the underlying net.Conn before tls.Conn.Close so Go's stdlib
		// closeNotify() cannot overwrite the write deadline to +5s and stall.
		var ncErr error
		if nc != nil {
			ncErr = nc.Close()
		}
		_ = raw.Close()
		return ncErr
	}
	timerDone := make(chan struct{})
	timer := time.AfterFunc(wsCloseWriteTimeout, func() {
		defer close(timerDone)
		if nc != nil {
			_ = nc.Close()
		}
	})
	err := raw.Close()
	if !timer.Stop() {
		<-timerDone
		return nil
	}
	return err
}

func (w *wsConn) Close() error {
	if !w.closed.CompareAndSwap(false, true) {
		return nil
	}
	graceful := false
	if w.writeMu.TryLock() {
		_ = w.raw.SetWriteDeadline(time.Now().Add(wsCloseWriteTimeout))
		var closeFrame [6]byte
		closeFrame[0] = 0x80 | wsOpClose
		closeFrame[1] = 0x80 // 0-length masked frame
		_, writeErr := w.raw.Write(closeFrame[:])
		graceful = writeErr == nil
		w.writeMu.Unlock()
	} else {
		// WriteFrame holds writeMu (possibly stalled on a blackholed socket): expire
		// the write deadline immediately so the underlying conn/TLS write unblocks.
		_ = w.raw.SetWriteDeadline(time.Now())
	}
	_ = w.raw.SetReadDeadline(time.Now())
	return closeRawConn(w.raw, graceful)
}
