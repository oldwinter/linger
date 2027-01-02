package mobilegateway

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"time"

	"github.com/flynn/noise"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

// wire is one WebSocket carrying a session: a LAN socket or a Relay data
// socket. Every message is binary.
type wire interface {
	Read(ctx context.Context) ([]byte, error)
	Write(ctx context.Context, message []byte) error
	Close(code int, reason string)
}

const (
	handshakeTimeout = 10 * time.Second
	writeTimeout     = 30 * time.Second
	// sessionWriteTimeout bounds a single phone session wire write. It matches
	// the Relay's 60-second silence budget while staying below the phone's
	// 70-second silence limit and the Gateway's 90-second idle timeout.
	sessionWriteTimeout = 60 * time.Second
	// idleTimeout closes a session that sent nothing, not even a ping.
	idleTimeout = 90 * time.Second
	// defaultPendingTimeout matches pairedphone.PendingLifetime so an unapproved
	// phone session never lingers open on pings after expiring in the database.
	defaultPendingTimeout = 10 * time.Minute
)

var errControlQueueFull = errors.New("control send queue full")

// Close codes a session ends with; docs/mobile.md lists them.
const (
	closeNormal   = 1000
	closeProtocol = 4400
	closeRefused  = 4403
	closeIdle     = 4408
)

type helloPayload struct {
	Type     string `json:"type"`
	Invite   string `json:"invite,omitempty"`
	Name     string `json:"name,omitempty"`
	Platform string `json:"platform,omitempty"`
	// DownlinkWindow optionally requests per-stream computer -> phone window
	// flow control in bytes; older phones omit it.
	DownlinkWindow int `json:"downlink_window,omitempty"`
}

type welcomePayload struct {
	Type    string    `json:"type"`
	PhoneID string    `json:"phone_id,omitempty"`
	Name    string    `json:"name,omitempty"`
	LAN     []string  `json:"lan"`
	VPN     *[]string `json:"vpn,omitempty"`
	// Relay is the first node, for phones that know only one.
	Relay  string  `json:"relay,omitempty"`
	Relays []Relay `json:"relays"`
	Code   string  `json:"code,omitempty"`
	// DownlinkWindow confirms the negotiated computer -> phone stream window.
	DownlinkWindow int `json:"downlink_window,omitempty"`
}

func negotiateDownlinkWindow(requested int) int {
	if requested <= 0 {
		return 0
	}
	return min(max(requested, minDownlinkWindow), maxDownlinkWindow)
}

type controlMessage struct {
	Type string `json:"type"`
	Code string `json:"code,omitempty"`
}

// session is one authenticated phone connection.
type session struct {
	gateway        *Gateway
	phone          Phone
	wire           wire
	route          string
	downlinkWindow int
	recv           *noise.CipherState
	send           *noise.CipherState
	logger         *slog.Logger
	phoneKey       []byte

	ctx         context.Context
	cancel      context.CancelCauseFunc
	outbound    *outboundQueue
	pacer       *bulkPacer
	asyncResets chan struct{}

	mu           sync.Mutex
	streams      map[uint32]*stream
	closing      bool
	streamWG     sync.WaitGroup
	pendingTimer *time.Timer
	expiryTimer  *time.Timer
	expiresAt    time.Time
}

// serve runs the handshake on a fresh socket and then the session until the
// socket closes. It owns the socket.
func (g *Gateway) serve(parent context.Context, w wire, route string) {
	refuse := func(code int, reason string) { w.Close(code, reason) }
	ctx, cancel := context.WithTimeout(parent, handshakeTimeout)
	defer cancel()
	r, err := newResponder(g.key)
	if err != nil {
		g.logger.Error("mobile.handshake_setup_failed", "error", err)
		refuse(closeProtocol, "handshake")
		return
	}
	first, err := w.Read(ctx)
	if err != nil || r.readFirst(first) != nil {
		refuse(closeProtocol, "handshake")
		return
	}
	second, err := r.writeSecond()
	if err != nil || w.Write(ctx, second) != nil {
		refuse(closeProtocol, "handshake")
		return
	}
	third, err := w.Read(ctx)
	if err != nil {
		refuse(closeProtocol, "handshake")
		return
	}
	payload, phoneKey, recv, send, err := r.readThird(third)
	if err != nil {
		refuse(closeProtocol, "handshake")
		return
	}
	var hello helloPayload
	if err := json.Unmarshal(payload, &hello); err != nil {
		hello.Type = ""
	}
	phone, code := g.authenticate(parent, hello, phoneKey)
	relays := g.Relays()
	firstRelay := ""
	if len(relays) > 0 {
		firstRelay = relays[0].URL
	}
	downlinkWindow := negotiateDownlinkWindow(hello.DownlinkWindow)
	vpnEndpoints := g.vpnEndpoints()
	if vpnEndpoints == nil {
		vpnEndpoints = []string{}
	}
	welcome := welcomePayload{Type: "welcome", PhoneID: phone.ID, Name: g.computerName, LAN: g.lanEndpoints(), VPN: &vpnEndpoints, Relay: firstRelay, Relays: relays, DownlinkWindow: downlinkWindow}
	switch {
	case code != "":
		welcome = welcomePayload{Type: "error", Code: code, LAN: []string{}}
	case phone.Pending:
		welcome = welcomePayload{Type: "pending", PhoneID: phone.ID, Name: g.computerName, Code: phone.ConfirmationCode, LAN: g.lanEndpoints(), VPN: &vpnEndpoints, Relay: firstRelay, Relays: relays, DownlinkWindow: downlinkWindow}
	}
	encoded, err := json.Marshal(welcome)
	if err != nil {
		refuse(closeProtocol, "handshake")
		return
	}
	ciphertext, err := send.Encrypt(nil, nil, encoded)
	if err != nil || w.Write(ctx, ciphertext) != nil || code != "" {
		if code != "" {
			g.logger.Info("mobile.session_refused", "code", code, "route", route)
		}
		refuse(closeRefused, code)
		return
	}
	cancel()
	sessionCtx, sessionCancel := context.WithCancelCause(context.WithValue(parent, connectionIDKey{}, ids.New("connection")))
	s := &session{
		gateway:        g,
		phone:          phone,
		wire:           w,
		route:          route,
		downlinkWindow: downlinkWindow,
		recv:           recv,
		send:           send,
		logger:         g.logger.With("phone_id", phone.ID, "route", route),
		ctx:            sessionCtx,
		cancel:         sessionCancel,
		outbound:       newOutboundQueue(sessionCtx),
		pacer:          newBulkPacer(route == "relay" && downlinkWindow == 0, time.Now),
		streams:        map[uint32]*stream{},
		phoneKey:       append([]byte(nil), phoneKey...), asyncResets: make(chan struct{}, maxOpenStreams),
	}
	defer s.shutdown(io.EOF)
	g.track(s)
	defer g.untrack(s)
	// A removal or approval that landed between admission and track found no
	// session to act on, so the phone's state is read once more.
	latest, err := g.phones.Resume(parent, phoneKey)
	switch {
	case errors.Is(err, ErrPhoneRevoked) || errors.Is(err, ErrUnknownPhone):
		s.shutdown(err)
		s.wire.Close(closeRefused, "PHONE_REMOVED")
		return
	case errors.Is(err, ErrSessionExpired):
		s.shutdown(err)
		s.wire.Close(closeRefused, "SESSION_EXPIRED")
		return
	case err == nil && phone.Pending && !latest.Pending:
		s.approveWithSession(latest.SessionDigest, latest.AccountID, latest.SessionID, latest.SessionExpiresAt)
	case err == nil && !latest.Pending:
		if s.updateSessionMetadata(latest.AccountID, latest.SessionID, latest.SessionExpiresAt) {
			s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
			return
		}
	case err != nil && !phone.Pending:
		if s.updateSessionMetadata(phone.AccountID, phone.SessionID, phone.SessionExpiresAt) {
			s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
			return
		}
	}
	if s.isClosing() {
		return
	}
	s.logger.Info("mobile.session_opened", "pending", s.pending())
	s.run()
	s.logger.Info("mobile.session_closed", "reason", context.Cause(sessionCtx))
}

func (g *Gateway) authenticate(ctx context.Context, hello helloPayload, phoneKey []byte) (Phone, string) {
	switch hello.Type {
	case "resume":
		phone, err := g.phones.Resume(ctx, phoneKey)
		return phone, phoneErrorCode(err, g.logger)
	case "pair":
		if !g.pairing.Allow() {
			return Phone{}, "RATE_LIMITED"
		}
		phone, err := g.phones.Pair(ctx, PairRequest{
			PublicKey: phoneKey, Invite: hello.Invite, Name: hello.Name, Platform: hello.Platform,
		})
		return phone, phoneErrorCode(err, g.logger)
	default:
		return Phone{}, "BAD_HELLO"
	}
}

func phoneErrorCode(err error, logger *slog.Logger) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrUnknownPhone):
		return "PHONE_UNKNOWN"
	case errors.Is(err, ErrPhoneRevoked):
		return "PHONE_REMOVED"
	case errors.Is(err, ErrInviteInvalid):
		return "INVITE_INVALID"
	case errors.Is(err, ErrBadPairRequest):
		return "BAD_HELLO"
	case errors.Is(err, ErrPairingExpired):
		return "PAIRING_EXPIRED"
	case errors.Is(err, ErrSessionExpired):
		return "SESSION_EXPIRED"
	default:
		logger.Error("mobile.authenticate_failed", "error", err)
		return "UNAVAILABLE"
	}
}

func (s *session) run() {
	s.startPendingDeadline()
	done := make(chan struct{})
	go func() {
		defer close(done)
		s.writeLoop()
	}()
	err := s.readLoop()
	idle := errors.Is(err, context.DeadlineExceeded) && s.ctx.Err() == nil
	s.shutdown(err)
	<-done
	if idle {
		s.wire.Close(closeIdle, "idle")
	} else {
		s.wire.Close(closeNormal, "")
	}
	s.streamWG.Wait()
}

func (s *session) startPendingDeadline() {
	s.mu.Lock()
	if !s.phone.Pending || s.closing || s.gateway == nil {
		s.mu.Unlock()
		return
	}
	timeout := s.gateway.effectivePendingTimeout()
	if timeout <= 0 {
		s.mu.Unlock()
		return
	}
	s.pendingTimer = time.AfterFunc(timeout, s.onPendingDeadline)
	s.mu.Unlock()
}

func (s *session) onPendingDeadline() {
	if !s.pending() || s.ctx.Err() != nil {
		return
	}
	if s.gateway != nil && s.gateway.phones != nil && len(s.phoneKey) > 0 {
		checkCtx, cancel := context.WithTimeout(s.ctx, handshakeTimeout)
		latest, err := s.gateway.phones.Resume(checkCtx, s.phoneKey)
		cancel()
		switch {
		case err == nil && !latest.Pending:
			s.approveWithSession(latest.SessionDigest, latest.AccountID, latest.SessionID, latest.SessionExpiresAt)
			return
		case errors.Is(err, ErrPhoneRevoked) || errors.Is(err, ErrUnknownPhone):
			s.wire.Close(closeRefused, "PHONE_REMOVED")
			s.shutdown(err)
			return
		case errors.Is(err, ErrSessionExpired):
			s.wire.Close(closeRefused, "SESSION_EXPIRED")
			s.shutdown(err)
			return
		}
	}
	s.wire.Close(closeRefused, "PAIRING_EXPIRED")
	s.shutdown(ErrPairingExpired)
}

func (s *session) shutdown(cause error) {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return
	}
	s.closing = true
	timer := s.pendingTimer
	s.pendingTimer = nil
	expiryTimer := s.expiryTimer
	s.expiryTimer = nil
	streams := make([]*stream, 0, len(s.streams))
	for _, st := range s.streams {
		streams = append(streams, st)
	}
	s.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
	if expiryTimer != nil {
		expiryTimer.Stop()
	}
	if cause == nil {
		cause = io.EOF
	}
	if s.gateway != nil && s.gateway.tunnels != nil {
		s.gateway.tunnels.stopSession(s)
	}
	s.cancel(cause)
	s.outbound.close()
	for _, st := range streams {
		st.abort(cause)
	}
}

func (s *session) isClosing() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closing
}

func (s *session) sessionRemaining() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.expiresAt.IsZero() {
		return 0
	}
	return time.Until(s.expiresAt)
}

func (s *session) expireNow(cause error, closeReason string) {
	phoneID := s.currentPhone().ID
	if s.gateway != nil && s.gateway.tunnels != nil && phoneID != "" {
		s.gateway.tunnels.stop(phoneID)
	}
	s.shutdown(cause)
	s.wire.Close(closeRefused, closeReason)
}

func (s *session) onSessionExpired() {
	s.mu.Lock()
	if s.closing || s.phone.Pending || s.expiresAt.IsZero() {
		s.mu.Unlock()
		return
	}
	remaining := time.Until(s.expiresAt)
	if remaining > 0 {
		s.expiryTimer = time.AfterFunc(remaining, s.onSessionExpired)
		s.mu.Unlock()
		return
	}
	s.expiryTimer = nil
	s.mu.Unlock()
	s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
}

func (s *session) updateSessionMetadata(accountID, sessionID string, expiresAt time.Time) bool {
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return false
	}
	if accountID != "" {
		s.phone.AccountID = accountID
	}
	if sessionID != "" {
		s.phone.SessionID = sessionID
	}
	if !s.phone.Pending && !expiresAt.IsZero() {
		expiresAt = expiresAt.UTC()
		s.phone.SessionExpiresAt = expiresAt
		s.expiresAt = expiresAt
		if s.expiryTimer != nil {
			s.expiryTimer.Stop()
			s.expiryTimer = nil
		}
		remaining := time.Until(expiresAt)
		if remaining <= 0 {
			s.mu.Unlock()
			return true
		}
		s.expiryTimer = time.AfterFunc(remaining, s.onSessionExpired)
	}
	s.mu.Unlock()
	return false
}

func (s *session) writeLoop() {
	var bulkTimer *time.Timer
	defer func() {
		if bulkTimer != nil {
			bulkTimer.Stop()
		}
	}()
	for {
		if s.ctx.Err() != nil {
			return
		}
		item, waitFor, ok := s.outbound.next(s.pacer.now(), s.pacer)
		if !ok {
			if waitFor > 0 {
				if bulkTimer == nil {
					bulkTimer = time.NewTimer(waitFor)
				} else {
					if !bulkTimer.Stop() {
						select {
						case <-bulkTimer.C:
						default:
						}
					}
					bulkTimer.Reset(waitFor)
				}
				select {
				case <-s.ctx.Done():
					return
				case <-s.outbound.notify:
				case <-bulkTimer.C:
				}
			} else {
				select {
				case <-s.ctx.Done():
					return
				case <-s.outbound.notify:
				}
			}
			continue
		}
		ciphertext, err := s.send.Encrypt(nil, nil, item.plaintext)
		if err != nil {
			s.shutdown(fmt.Errorf("encrypt: %w", err))
			return
		}
		start := s.pacer.now()
		ctx, cancel := context.WithTimeout(s.ctx, sessionWriteTimeout)
		err = s.wire.Write(ctx, ciphertext)
		cancel()
		if err != nil {
			s.shutdown(fmt.Errorf("write: %w", err))
			return
		}
		now := s.pacer.now()
		elapsed := now.Sub(start)
		if item.bulk {
			s.pacer.recordBulkWrite(now, item.payloadBytes, elapsed)
		} else if elapsed >= slowWriteThreshold {
			s.pacer.recordCongestion(now, elapsed)
		}
	}
}

func (s *session) readLoop() error {
	for {
		ctx, cancel := context.WithTimeout(s.ctx, idleTimeout)
		ciphertext, err := s.wire.Read(ctx)
		cancel()
		if err != nil {
			return err
		}
		plaintext, err := s.recv.Decrypt(nil, nil, ciphertext)
		if err != nil {
			return fmt.Errorf("decrypt: %w", err)
		}
		f, err := decodeFrame(plaintext)
		if err != nil {
			return err
		}
		if err := s.handle(f); err != nil {
			return err
		}
	}
}

// emitStream queues one HTTP response frame into its per-stream FIFO queue.
// It blocks when the stream's bounded queue is full so downloads apply
// backpressure without starving interactive requests, voice, or heartbeats.
func (s *session) emitStream(ctx context.Context, streamID uint32, kind frameType, payload []byte, class streamClass) error {
	encoded, err := encodeFrame(kind, streamID, payload)
	if err != nil {
		return err
	}
	payloadBytes := 0
	if kind == frameData {
		payloadBytes = len(payload)
	}
	return s.outbound.enqueueStream(ctx, streamID, encoded, payloadBytes, class)
}

func (s *session) emitStreamJSON(ctx context.Context, streamID uint32, kind frameType, value any, class streamClass) error {
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return s.emitStream(ctx, streamID, kind, encoded, class)
}

// emitUrgent queues a socket, upload-window, or reset frame ahead of HTTP
// response streams.
func (s *session) emitUrgent(ctx context.Context, kind frameType, streamID uint32, payload []byte) error {
	encoded, err := encodeFrame(kind, streamID, payload)
	if err != nil {
		return err
	}
	return s.outbound.enqueueUrgentStream(ctx, streamID, kind == frameReset, encoded)
}

func (s *session) emitUrgentJSON(ctx context.Context, kind frameType, streamID uint32, value any) error {
	encoded, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return s.emitUrgent(ctx, kind, streamID, encoded)
}

func (s *session) handle(f frame) error {
	if f.stream == controlStream {
		if f.kind != frameControl {
			return errMalformedFrame
		}
		var message controlMessage
		if err := json.Unmarshal(f.payload, &message); err != nil {
			return errMalformedFrame
		}
		if message.Type == "ping" {
			if encoded, err := json.Marshal(controlMessage{Type: "pong"}); err == nil {
				s.tryControl(encoded)
			}
		}
		return nil
	}
	if s.pending() {
		if f.kind != frameRequest && f.kind != frameSocket {
			return nil
		}
		s.emitResetAsync(f.stream, resetPayload{Code: "PAIRING_PENDING"})
		return nil
	}
	switch f.kind {
	case frameRequest, frameSocket:
		return s.open(f)
	case frameData, frameText:
		st := s.lookup(f.stream)
		if st == nil {
			return nil // a late frame for a stream that already ended
		}
		return st.deliver(f.kind, f.payload)
	case frameWindow:
		if s.downlinkWindow <= 0 || len(f.payload) != 4 {
			return errMalformedFrame
		}
		increment := binary.BigEndian.Uint32(f.payload)
		if increment == 0 {
			return errMalformedFrame
		}
		if st := s.lookup(f.stream); st != nil {
			st.grantSendWindow(increment)
		}
		return nil
	case frameEnd:
		if st := s.lookup(f.stream); st != nil {
			st.finishInput()
		}
		return nil
	case frameReset:
		if st := s.lookup(f.stream); st != nil {
			st.abort(errStreamReset)
		}
		s.outbound.purgeStream(f.stream)
		return nil
	default:
		return errMalformedFrame
	}
}

// The reader and approval path cannot block behind the socket writer.
func (s *session) tryControl(payload []byte) bool {
	encoded, err := encodeFrame(frameControl, controlStream, payload)
	return err == nil && s.outbound.tryBounded(true, outboundFrame{plaintext: encoded})
}
func (s *session) tryReset(streamID uint32, payload []byte) bool {
	encoded, err := encodeFrame(frameReset, streamID, payload)
	return err == nil && s.outbound.tryBounded(false, outboundFrame{plaintext: encoded, streamID: streamID, keepOnPurge: true})
}

func (s *session) emitResetAsync(streamID uint32, value any) {
	encoded, err := json.Marshal(value)
	if err != nil {
		return
	}
	if s.tryReset(streamID, encoded) || s.ctx.Err() != nil {
		return
	}
	if s.asyncResets == nil {
		return
	}
	s.mu.Lock()
	if s.closing || s.ctx.Err() != nil {
		s.mu.Unlock()
		return
	}
	select {
	case s.asyncResets <- struct{}{}:
		s.streamWG.Add(1)
		s.mu.Unlock()
		go func() {
			defer s.streamWG.Done()
			defer func() { <-s.asyncResets }()
			_ = s.emitUrgent(s.ctx, frameReset, streamID, encoded)
		}()
	default:
		s.mu.Unlock()
	}
}

func (s *session) pending() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.phone.Pending
}

// currentPhone returns the phone as approval may have updated it.
func (s *session) currentPhone() Phone {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.phone
}

// approve turns a pending session into a working one. Enqueuing is
// non-blocking so a stalled pending session with a full urgent queue cannot
// block desktop approval; that session is closed instead and reconnects as
// already approved.
// approve turns a pending session into a working one without updating account
// metadata or session expiry timers.
func (s *session) approve(digest []byte) {
	s.approveWithSession(digest, "", "", time.Time{})
}

func (s *session) approveWithSession(digest []byte, accountID, sessionID string, expiresAt time.Time) {
	encoded, err := json.Marshal(controlMessage{Type: "approved"})
	if err != nil {
		return
	}
	s.mu.Lock()
	if !s.phone.Pending || s.closing {
		s.mu.Unlock()
		return
	}
	if !s.tryControl(encoded) {
		s.mu.Unlock()
		if s.logger != nil {
			s.logger.Warn("mobile.approve_queue_full")
		}
		s.shutdown(errControlQueueFull)
		return
	}
	s.phone.Pending = false
	s.phone.ConfirmationCode = ""
	s.phone.SessionDigest = append([]byte(nil), digest...)
	if accountID != "" {
		s.phone.AccountID = accountID
	}
	if sessionID != "" {
		s.phone.SessionID = sessionID
	}
	timer := s.pendingTimer
	s.pendingTimer = nil
	expiredNow := false
	if !expiresAt.IsZero() {
		expiresAt = expiresAt.UTC()
		s.phone.SessionExpiresAt = expiresAt
		s.expiresAt = expiresAt
		if s.expiryTimer != nil {
			s.expiryTimer.Stop()
			s.expiryTimer = nil
		}
		remaining := time.Until(expiresAt)
		if remaining <= 0 {
			expiredNow = true
		} else {
			s.expiryTimer = time.AfterFunc(remaining, s.onSessionExpired)
		}
	}
	s.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
	if expiredNow {
		s.expireNow(ErrSessionExpired, "SESSION_EXPIRED")
	}
}

func (s *session) lookup(id uint32) *stream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[id]
}

func (s *session) open(f frame) error {
	if f.stream%2 == 0 {
		return errMalformedFrame
	}
	s.mu.Lock()
	if s.closing {
		s.mu.Unlock()
		return nil
	}
	if err := s.ctx.Err(); err != nil {
		s.mu.Unlock()
		return err
	}
	if _, exists := s.streams[f.stream]; exists {
		s.mu.Unlock()
		return errMalformedFrame
	}
	if len(s.streams) >= maxOpenStreams {
		s.mu.Unlock()
		s.emitResetAsync(f.stream, controlMessage{Type: "reset", Code: "TOO_MANY_STREAMS"})
		return nil
	}
	st := newStream(s, f.stream)
	s.streams[f.stream] = st
	s.streamWG.Add(1)
	s.mu.Unlock()
	if f.kind == frameRequest {
		go func() {
			defer s.streamWG.Done()
			s.dispatchRequest(st, f.payload)
		}()
	} else {
		go func() {
			defer s.streamWG.Done()
			s.dispatchSocket(st, f.payload)
		}()
	}
	return nil
}

func (s *session) release(id uint32) {
	s.mu.Lock()
	delete(s.streams, id)
	s.mu.Unlock()
}
