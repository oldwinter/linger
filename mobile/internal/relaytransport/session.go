package relaytransport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
)

const (
	defaultHandshakeTimeout   = 10 * time.Second
	defaultWriteTimeout       = 30 * time.Second
	keepalivePingWriteTimeout = 2 * time.Second
	defaultKeepaliveInterval  = 25 * time.Second
	sendQueueDepth            = 256
	// DefaultMaxStreamRecvBuffer bounds unread response body bytes buffered on one
	// stream if a consumer stops reading resp.Body.
	DefaultMaxStreamRecvBuffer = 32 << 20
	maxStreamRecvChunks        = 16384
)

var (
	// ErrStreamRecvBufferExceeded indicates an inbound stream exceeded its
	// configured unread receive buffer limit.
	ErrStreamRecvBufferExceeded = errors.New("relay stream receive buffer exceeded")
	controlPongFrame            = mustEncodeControlPong()
)

func mustEncodeControlPong() []byte {
	payload, err := json.Marshal(ControlMessage{Type: "pong"})
	if err != nil {
		panic(err)
	}
	frame, err := EncodeFrame(FrameControl, ControlStream, payload)
	if err != nil {
		panic(err)
	}
	return frame
}

// HelloPayload is sent encrypted inside Noise_XK message 3 to either pair a
// new phone with an invite or resume an already paired phone session.
type HelloPayload struct {
	Type     string `json:"type"`
	Invite   string `json:"invite,omitempty"`
	Name     string `json:"name,omitempty"`
	Platform string `json:"platform,omitempty"`
}

// RelayEndpoint describes one Relay node advertised by the computer in a
// pairing URI or WelcomePayload.
type RelayEndpoint struct {
	ID              string   `json:"id"`
	URL             string   `json:"url"`
	Label           string   `json:"label"`
	SPKIPins        []string `json:"spki_pins,omitempty"`
	StaticPublicKey string   `json:"static_public_key,omitempty"`
}

// WelcomePayload is the computer's first encrypted transport message (nonce 0).
type WelcomePayload struct {
	Type    string          `json:"type"`
	PhoneID string          `json:"phone_id,omitempty"`
	Name    string          `json:"name,omitempty"`
	LAN     []string        `json:"lan"`
	VPN     []string        `json:"vpn"`
	Relay   string          `json:"relay,omitempty"`
	Relays  []RelayEndpoint `json:"relays"`
	Code    string          `json:"code,omitempty"`
}

// ControlMessage is exchanged on stream 0 (ControlStream).
type ControlMessage struct {
	Type string `json:"type"`
	Code string `json:"code,omitempty"`
}

// RequestHead is the JSON payload of a FrameRequest frame.
type RequestHead struct {
	Method  string              `json:"method"`
	Path    string              `json:"path"`
	Headers map[string][]string `json:"headers"`
}

// ResponseHead is the JSON payload of a FrameResponse frame.
type ResponseHead struct {
	Status  int                 `json:"status"`
	Headers map[string][]string `json:"headers"`
}

// ResetPayload is the JSON payload of a FrameReset frame.
type ResetPayload struct {
	Code string `json:"code"`
}

// RefusedError reports that the computer refused the Noise session in its
// welcome message (for example PHONE_REMOVED, INVITE_INVALID, PAIRING_EXPIRED).
type RefusedError struct {
	Code string
}

// PhoneRevokedCode returns the normalized revocation code ("PHONE_REMOVED" or
// "PHONE_UNKNOWN") when err represents a host-side phone revocation delivered
// either in a Noise_XK welcome refusal or via WebSocket close code 4403.
func PhoneRevokedCode(err error) string {
	if err == nil {
		return ""
	}
	var refused *RefusedError
	if errors.As(err, &refused) {
		switch strings.ToUpper(strings.TrimSpace(refused.Code)) {
		case "PHONE_REMOVED":
			return "PHONE_REMOVED"
		case "PHONE_UNKNOWN":
			return "PHONE_UNKNOWN"
		}
	}
	if ce, ok := AsCloseError(err); ok && ce.Code == CloseRefused {
		switch strings.ToUpper(strings.TrimSpace(ce.Reason)) {
		case "PHONE_REMOVED":
			return "PHONE_REMOVED"
		case "PHONE_UNKNOWN":
			return "PHONE_UNKNOWN"
		}
	}
	return ""
}

// IsPhoneRevokedError reports whether err indicates the computer revoked or no
// longer recognizes this paired phone (PHONE_REMOVED or PHONE_UNKNOWN).
func IsPhoneRevokedError(err error) bool {
	return PhoneRevokedCode(err) != ""
}

// Error formats the session refusal code.
func (e *RefusedError) Error() string {
	if e == nil {
		return ""
	}
	return "mobile gateway refused session: " + e.Code
}

// StreamResetError reports that the computer reset a single HTTP stream
// (for example PAIRING_PENDING, TOO_MANY_STREAMS, BAD_REQUEST, ABORTED).
type StreamResetError struct {
	Code string
}

// Error formats the stream reset code.
func (e *StreamResetError) Error() string {
	if e == nil {
		return ""
	}
	return "mobile gateway reset stream: " + e.Code
}

// ErrSessionClosed is returned when a request is attempted on a closed session.
var ErrSessionClosed = errors.New("relay session closed")

// DefaultPlatform returns a TeamHub-valid pairing platform ("ios" or "android").
func DefaultPlatform() string {
	if runtime.GOOS == "darwin" || runtime.GOOS == "ios" {
		return "ios"
	}
	return "android"
}

// NormalizePlatform maps arbitrary OS names onto TeamHub's accepted phone
// platform values ("ios" or "android").
func NormalizePlatform(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "ios", "darwin", "macos":
		return "ios"
	case "android":
		return "android"
	default:
		return DefaultPlatform()
	}
}

// DialConfig configures a single Noise_XK session dial.
type DialConfig struct {
	// EndpointURL is the base WebSocket/HTTP URL (e.g. wss://relay.example or
	// ws://192.168.1.20:7787) or full /v1/connect/<host_id> URL. Ignored if
	// Wire is supplied.
	EndpointURL string
	// HostPublicKey is the pinned 32-byte X25519 static public key of the host.
	HostPublicKey []byte
	// PhoneKey is the phone's 32-byte X25519 static key pair.
	PhoneKey KeyPair
	// Hello is sent in handshake message 3. Defaults to {"type":"resume"}.
	Hello HelloPayload
	// Dialer overrides the default WebSocket dialer when Wire is nil.
	Dialer *websocket.Dialer
	// SPKIPins optionally pins one or more leaf certificate DER
	// SubjectPublicKeyInfo SHA-256 digests (primary + backup for rotation).
	// When non-empty, Dial refuses plaintext ws:// endpoints and verifies the
	// leaf SPKI in constant time over TLS >= 1.2.
	SPKIPins []string
	// Wire injects a pre-opened transport for deterministic testing.
	Wire Wire
	// HandshakeTimeout bounds the 3-step handshake + welcome exchange.
	HandshakeTimeout time.Duration
	// KeepaliveInterval sets how often stream-0 pings are sent. Zero uses 25s;
	// a negative value disables keepalives.
	KeepaliveInterval time.Duration
	// KeepaliveTimeout closes the session when a stream-0 ping goes unanswered
	// for this long (detecting half-open TCP/NAT sockets). Zero defaults to
	// max(KeepaliveInterval*2, 5s) when keepalives are enabled.
	KeepaliveTimeout time.Duration
	// RouteLabel tags this session (e.g. "lan", "tailscale", "relay").
	RouteLabel string
	// OnApproved is invoked asynchronously if a pending session becomes approved.
	OnApproved func()
	// OnRTTUpdated is invoked asynchronously whenever a control pong updates the
	// measured round-trip latency of this session.
	OnRTTUpdated func(time.Duration)
	// OnRevoked is invoked when the session terminates because the host revoked
	// or no longer recognizes this phone (PHONE_REMOVED or PHONE_UNKNOWN).
	OnRevoked func(error)
	// OnClosed is invoked synchronously during session shutdown (strictly outside
	// s.mu and before Closed() unblocks) so Transport can clear its active session
	// pointer and advance routeSeq immediately.
	OnClosed func(*Session)
	// MaxStreamRecvBuffer optionally overrides DefaultMaxStreamRecvBuffer per stream.
	MaxStreamRecvBuffer int
}

// Session is one live, Noise_XK-encrypted multiplexed session with a TeamHub
// Mobile Gateway. It implements http.RoundTripper and is safe for concurrent use.
type Session struct {
	wire               Wire
	send               *noise.CipherState
	recv               *noise.CipherState
	welcome            WelcomePayload
	routeLabel         string
	endpoint           string
	onApproved         func()
	onRTTUpdated       func(time.Duration)
	onRevoked          func(error)
	onClosed           func(*Session)
	onClosedDone       chan struct{}
	maxStreamRecvBytes int
	revocationNotified atomic.Bool
	installedSeqVal    atomic.Uint64
	superseded         atomic.Bool

	ctx    context.Context
	cancel context.CancelCauseFunc
	closed chan struct{}

	out         chan []byte
	urgent      chan []byte
	pongCh      chan struct{}
	rttSignalCh chan struct{}
	rttDone     chan struct{}
	keepaliveCh chan uint64
	suspendCh   chan struct{}

	// pingWriteMu fences bounded keepalive ping wire writes against SetSuspended(true).
	// Strict acyclic lock order: Transport.mu -> Session.pingWriteMu -> Session.mu.
	pingWriteMu sync.Mutex

	mu               sync.Mutex
	nextStreamID     uint32
	streams          map[uint32]*clientStream
	closing          bool
	closeErr         error
	suspended        bool
	suspendGen       uint64
	pending          bool
	confirmationCode string
	approvedCh       chan struct{}
	approvedOnce     sync.Once
	lastRTT          time.Duration
	lastPongAt       time.Time
	pendingPingAt    time.Time
	pongWaiters      []chan time.Duration
}

// Dial opens a WebSocket (unless cfg.Wire is provided), completes the Noise_XK
// handshake pinned to cfg.HostPublicKey, validates the encrypted welcome, and
// starts the background read/write/keepalive loops.
func Dial(ctx context.Context, cfg DialConfig) (*Session, error) {
	if len(cfg.HostPublicKey) != 32 {
		return nil, errors.New("host public key must be 32 bytes")
	}
	if len(cfg.PhoneKey.Private) != 32 || len(cfg.PhoneKey.Public) != 32 {
		return nil, errors.New("phone key pair must be 32 bytes")
	}
	hello := cfg.Hello
	if strings.TrimSpace(hello.Type) == "" {
		hello.Type = "resume"
	}
	if hello.Type == "pair" {
		hello.Platform = NormalizePlatform(hello.Platform)
	}
	helloBytes, err := json.Marshal(hello)
	if err != nil {
		return nil, fmt.Errorf("marshal hello: %w", err)
	}

	handshakeTimeout := cfg.HandshakeTimeout
	if handshakeTimeout <= 0 {
		handshakeTimeout = defaultHandshakeTimeout
	}
	hsCtx, hsCancel := context.WithTimeout(ctx, handshakeTimeout)
	defer hsCancel()

	w := cfg.Wire
	if w == nil {
		hostID := HostIDOf(cfg.HostPublicKey)
		w, err = DialWSWithPins(hsCtx, cfg.EndpointURL, hostID, cfg.Dialer, cfg.SPKIPins)
		if err != nil {
			return nil, err
		}
	}

	fail := func(code int, reason string, cause error) (*Session, error) {
		w.Close(code, reason)
		return nil, cause
	}

	hsStart := time.Now()
	initiator, err := NewInitiator(cfg.PhoneKey, cfg.HostPublicKey, nil)
	if err != nil {
		return fail(CloseProtocol, "handshake", err)
	}
	first, err := initiator.WriteFirst()
	if err != nil {
		return fail(CloseProtocol, "handshake", err)
	}
	if err := w.Write(hsCtx, first); err != nil {
		return fail(CloseProtocol, "handshake", err)
	}
	second, err := w.Read(hsCtx)
	if err != nil {
		return fail(CloseProtocol, "handshake", err)
	}
	if err := initiator.ReadSecond(second); err != nil {
		return fail(CloseProtocol, "handshake", err)
	}
	third, sendCipher, recvCipher, err := initiator.WriteThird(helloBytes)
	if err != nil {
		return fail(CloseProtocol, "handshake", err)
	}
	if err := w.Write(hsCtx, third); err != nil {
		return fail(CloseProtocol, "handshake", err)
	}

	welcomeCiphertext, err := w.Read(hsCtx)
	if err != nil {
		return fail(CloseProtocol, "handshake", err)
	}
	hsElapsed := time.Since(hsStart)
	// The 3-message Noise_XK handshake plus encrypted welcome covers two network
	// round trips; halve it as the initial RTT estimate until the first pong.
	initialRTT := hsElapsed / 2
	if initialRTT <= 0 && hsElapsed > 0 {
		initialRTT = time.Millisecond
	}
	welcomePlain, err := recvCipher.Decrypt(nil, nil, welcomeCiphertext)
	if err != nil {
		return fail(CloseProtocol, "handshake", fmt.Errorf("%w: decrypt welcome: %w", ErrHandshake, err))
	}
	var welcome WelcomePayload
	if err := json.Unmarshal(welcomePlain, &welcome); err != nil {
		return fail(CloseProtocol, "handshake", fmt.Errorf("%w: parse welcome: %w", ErrHandshake, err))
	}
	switch welcome.Type {
	case "error":
		code := strings.TrimSpace(welcome.Code)
		if code == "" {
			code = "REFUSED"
		}
		return fail(CloseRefused, code, &RefusedError{Code: code})
	case "welcome", "pending":
	default:
		return fail(CloseProtocol, "handshake", fmt.Errorf("%w: unexpected welcome type %q", ErrHandshake, welcome.Type))
	}

	maxStreamRecv := cfg.MaxStreamRecvBuffer
	if maxStreamRecv <= 0 {
		maxStreamRecv = DefaultMaxStreamRecvBuffer
	}
	var rttDone chan struct{}
	if cfg.OnRTTUpdated != nil {
		rttDone = make(chan struct{})
	}
	sessionCtx, sessionCancel := context.WithCancelCause(context.Background())
	s := &Session{
		wire:               w,
		send:               sendCipher,
		recv:               recvCipher,
		welcome:            welcome,
		routeLabel:         cfg.RouteLabel,
		endpoint:           cfg.EndpointURL,
		onApproved:         cfg.OnApproved,
		onRTTUpdated:       cfg.OnRTTUpdated,
		onRevoked:          cfg.OnRevoked,
		onClosed:           cfg.OnClosed,
		onClosedDone:       make(chan struct{}),
		maxStreamRecvBytes: maxStreamRecv,
		ctx:                sessionCtx,
		cancel:             sessionCancel,
		closed:             make(chan struct{}),
		out:                make(chan []byte, sendQueueDepth),
		urgent:             make(chan []byte, sendQueueDepth),
		pongCh:             make(chan struct{}, 1),
		rttSignalCh:        make(chan struct{}, 1),
		rttDone:            rttDone,
		keepaliveCh:        make(chan uint64, 1),
		suspendCh:          make(chan struct{}, 1),
		nextStreamID:       1,
		streams:            make(map[uint32]*clientStream),
		pending:            welcome.Type == "pending",
		confirmationCode:   welcome.Code,
		approvedCh:         make(chan struct{}),
		lastRTT:            initialRTT,
	}
	if !s.pending {
		s.approvedOnce.Do(func() { close(s.approvedCh) })
	}

	keepalive := cfg.KeepaliveInterval
	if keepalive == 0 {
		keepalive = defaultKeepaliveInterval
	}
	keepaliveTimeout := cfg.KeepaliveTimeout
	if keepalive > 0 && keepaliveTimeout <= 0 {
		keepaliveTimeout = max(keepalive*2, 5*time.Second)
	}
	hsCancel()
	go s.run(keepalive, keepaliveTimeout)
	return s, nil
}

// Welcome returns a defensive copy of the computer's WelcomePayload.
func (s *Session) Welcome() WelcomePayload {
	out := s.welcome
	out.LAN = append([]string(nil), s.welcome.LAN...)
	if s.welcome.VPN != nil {
		out.VPN = make([]string, len(s.welcome.VPN))
		copy(out.VPN, s.welcome.VPN)
	}
	if len(s.welcome.Relays) > 0 {
		out.Relays = make([]RelayEndpoint, len(s.welcome.Relays))
		for i, r := range s.welcome.Relays {
			out.Relays[i] = r
			if len(r.SPKIPins) > 0 {
				out.Relays[i].SPKIPins = append([]string(nil), r.SPKIPins...)
			}
		}
	}
	return out
}

// RouteLabel returns the route tier label configured when dialing this session.
func (s *Session) RouteLabel() string { return s.routeLabel }

// Endpoint returns the dialed endpoint URL of this session.
func (s *Session) Endpoint() string { return s.endpoint }

// Pending reports whether this phone pairing is still waiting for approval on
// the computer.
func (s *Session) Pending() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pending
}

// ConfirmationCode returns the 6-digit confirmation code while pending, or "".
func (s *Session) ConfirmationCode() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.confirmationCode
}

// WaitApproved blocks until the session is approved, closed, or ctx expires.
func (s *Session) WaitApproved(ctx context.Context) error {
	select {
	case <-s.approvedCh:
		return nil
	case <-s.closed:
		return s.Err()
	case <-ctx.Done():
		return context.Cause(ctx)
	}
}

// Closed returns a channel that closes when the session terminates.
func (s *Session) Closed() <-chan struct{} { return s.closed }

type peerCloseReporter interface {
	PeerCloseErr() error
}

type peerCloseSignal interface {
	PeerCloseSeen() <-chan struct{}
}

func wirePeerCloseErr(w Wire) error {
	if r, ok := w.(peerCloseReporter); ok {
		return r.PeerCloseErr()
	}
	return nil
}

func wirePeerCloseSeen(w Wire) <-chan struct{} {
	if s, ok := w.(peerCloseSignal); ok {
		return s.PeerCloseSeen()
	}
	return nil
}

func (s *Session) setInstalledSeq(seq uint64) {
	if s != nil {
		s.installedSeqVal.Store(seq)
	}
}

func (s *Session) installedSeq() uint64 {
	if s == nil {
		return 0
	}
	return s.installedSeqVal.Load()
}

func (s *Session) markSuperseded() {
	if s != nil {
		s.superseded.Store(true)
	}
}

func (s *Session) isSuperseded() bool {
	if s == nil {
		return false
	}
	return s.superseded.Load()
}

func (s *Session) claimRevocationNotified() bool {
	if s == nil {
		return false
	}
	return s.revocationNotified.CompareAndSwap(false, true)
}

// Err returns the session termination cause once closed, or nil while open.
func (s *Session) Err() error {
	s.mu.Lock()
	err := s.closeErr
	s.mu.Unlock()
	if IsPhoneRevokedError(err) {
		return err
	}
	if !s.isSuperseded() {
		if pe := wirePeerCloseErr(s.wire); IsPhoneRevokedError(pe) {
			return pe
		}
	}
	if err != nil {
		return err
	}
	select {
	case <-s.closed:
		if s.ctx != nil {
			if cause := context.Cause(s.ctx); cause != nil {
				return cause
			}
		}
		return ErrSessionClosed
	default:
		return nil
	}
}

// Close shuts down the session cleanly and waits for its transport loops to exit.
func (s *Session) Close() error {
	s.shutdown(ErrSessionClosed)
	s.wire.Close(CloseNormal, "")
	<-s.closed
	return nil
}

// RTT returns the most recently measured round-trip latency for this session.
func (s *Session) RTT() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastRTT
}

// SetSuspended pauses periodic Noise_XK keepalive pings while suspended (for
// example during Android Doze or iOS backgrounding) and resumes them promptly
// on foreground return without triggering a stale keepalive timeout.
func (s *Session) SetSuspended(suspended bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	changed := s.suspended != suspended
	if changed {
		s.suspended = suspended
		s.suspendGen++
	}
	if suspended {
		// Clear any in-flight ping timestamp and discard any queued keepalive
		// ping so prolonged OS sleep never emits post-suspend pings or triggers
		// a false keepalive timeout upon resume.
		s.pendingPingAt = time.Time{}
		select {
		case <-s.keepaliveCh:
		default:
		}
	}
	s.mu.Unlock()
	if suspended {
		// Fence any in-flight bounded keepalive ping write that passed the
		// (suspended, suspendGen) check just before SetSuspended(true) ran.
		// s.mu is NOT held here, preserving strict lock order pingWriteMu -> s.mu.
		s.pingWriteMu.Lock()
		s.pingWriteMu.Unlock()
	}
	if !changed {
		return
	}
	select {
	case s.suspendCh <- struct{}{}:
	default:
	}
}

// Suspended reports whether periodic keepalives are currently paused.
func (s *Session) Suspended() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.suspended
}

func (s *Session) keepaliveSnapshot() (bool, uint64) {
	if s == nil {
		return true, 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.suspended, s.suspendGen
}

// pingIfGeneration queues a keepalive ping strictly if the session is still
// unsuspended at expectedGen. writeLoop re-checks (s.suspended, s.suspendGen)
// under s.mu before arming pendingPingAt or encrypting the ping frame, so a
// racing keepalive tick can never emit a ping or re-arm pendingPingAt after
// SetSuspended(true) returns.
func (s *Session) pingIfGeneration(expectedGen uint64) error {
	if s == nil {
		return ErrSessionClosed
	}
	s.mu.Lock()
	if s.closing || s.suspended || s.suspendGen != expectedGen {
		s.mu.Unlock()
		return nil
	}
	select {
	case s.keepaliveCh <- expectedGen:
	default:
	}
	s.mu.Unlock()
	return nil
}

// Ping sends a control-stream ping immediately and starts a live RTT timer.
func (s *Session) Ping(ctx context.Context) error {
	encoded, err := json.Marshal(ControlMessage{Type: "ping"})
	if err != nil {
		return err
	}
	s.mu.Lock()
	if s.pendingPingAt.IsZero() {
		s.pendingPingAt = time.Now()
	}
	s.mu.Unlock()
	if err := s.enqueue(ctx, s.urgent, FrameControl, ControlStream, encoded); err != nil {
		s.mu.Lock()
		s.pendingPingAt = time.Time{}
		s.mu.Unlock()
		return err
	}
	return nil
}

// MeasureRTT sends a control ping and blocks until the peer answers with a
// control pong (updating the session's live RTT) or ctx expires.
func (s *Session) MeasureRTT(ctx context.Context) (time.Duration, error) {
	waitCh := make(chan time.Duration, 1)
	s.mu.Lock()
	if s.closing {
		err := s.closeErr
		if err == nil {
			err = ErrSessionClosed
		}
		s.mu.Unlock()
		return 0, err
	}
	s.pongWaiters = append(s.pongWaiters, waitCh)
	s.mu.Unlock()

	if err := s.Ping(ctx); err != nil {
		s.removePongWaiter(waitCh)
		return 0, err
	}
	select {
	case rtt := <-waitCh:
		return rtt, nil
	case <-s.closed:
		return 0, s.Err()
	case <-ctx.Done():
		s.removePongWaiter(waitCh)
		return 0, context.Cause(ctx)
	}
}

func (s *Session) removePongWaiter(target chan time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i, ch := range s.pongWaiters {
		if ch == target {
			s.pongWaiters = append(s.pongWaiters[:i], s.pongWaiters[i+1:]...)
			return
		}
	}
}

func (s *Session) recordPong() {
	now := time.Now()
	s.mu.Lock()
	var rtt time.Duration
	if !s.pendingPingAt.IsZero() {
		rtt = now.Sub(s.pendingPingAt)
		if rtt < 0 {
			rtt = 0
		}
		s.lastRTT = rtt
		s.pendingPingAt = time.Time{}
	} else {
		rtt = s.lastRTT
	}
	s.lastPongAt = now
	waiters := s.pongWaiters
	s.pongWaiters = nil
	closing := s.closing
	cb := s.onRTTUpdated
	s.mu.Unlock()

	for _, ch := range waiters {
		select {
		case ch <- rtt:
		default:
		}
	}
	if cb != nil && !closing {
		if s.rttSignalCh != nil {
			select {
			case s.rttSignalCh <- struct{}{}:
			default:
			}
		} else {
			go cb(rtt)
		}
	}
}

func (s *Session) run(keepalive, keepaliveTimeout time.Duration) {
	defer close(s.closed)
	writeDone := make(chan struct{})
	go func() {
		defer close(writeDone)
		s.writeLoop()
	}()
	var keepaliveDone chan struct{}
	if keepalive > 0 {
		keepaliveDone = make(chan struct{})
		go func() {
			defer close(keepaliveDone)
			s.keepaliveLoop(keepalive, keepaliveTimeout)
		}()
	}
	if s.onRTTUpdated != nil && s.rttSignalCh != nil {
		go func() {
			if s.rttDone != nil {
				defer close(s.rttDone)
			}
			s.rttNotifyLoop()
		}()
	} else if s.rttDone != nil {
		close(s.rttDone)
	}
	err := s.readLoop()
	s.shutdown(err)
	if s.onClosedDone != nil {
		<-s.onClosedDone
	}
	<-writeDone
	if keepaliveDone != nil {
		<-keepaliveDone
	}
	s.wire.Close(CloseNormal, "")
}

func (s *Session) rttNotifyLoop() {
	for {
		if s.ctx.Err() != nil {
			return
		}
		select {
		case <-s.ctx.Done():
			return
		case <-s.rttSignalCh:
			if s.ctx.Err() != nil {
				return
			}
			s.mu.Lock()
			rtt := s.lastRTT
			closing := s.closing
			s.mu.Unlock()
			if closing {
				return
			}
			select {
			case <-s.closed:
				return
			default:
			}
			s.onRTTUpdated(rtt)
		}
	}
}

func (s *Session) keepaliveLoop(interval, timeout time.Duration) {
	var ticker *time.Ticker
	var tickC <-chan time.Time

	startTicker := func() {
		if ticker == nil {
			ticker = time.NewTicker(interval)
			tickC = ticker.C
		}
	}
	stopTicker := func() {
		if ticker != nil {
			ticker.Stop()
			ticker = nil
			tickC = nil
		}
	}
	defer stopTicker()

	wasSuspended, _ := s.keepaliveSnapshot()
	if !wasSuspended {
		startTicker()
	}

	for {
		select {
		case <-s.ctx.Done():
			return
		case <-s.suspendCh:
			suspended, gen := s.keepaliveSnapshot()
			if suspended {
				stopTicker()
				wasSuspended = true
				continue
			}
			if wasSuspended {
				s.mu.Lock()
				if !s.suspended && s.suspendGen == gen {
					s.pendingPingAt = time.Time{}
				}
				s.mu.Unlock()
				wasSuspended = false
				startTicker()
				_ = s.pingIfGeneration(gen)
			} else {
				startTicker()
			}
		case <-tickC:
			suspended, gen := s.keepaliveSnapshot()
			if suspended {
				stopTicker()
				wasSuspended = true
				continue
			}
			if timeout > 0 {
				s.mu.Lock()
				timedOut := !s.suspended && s.suspendGen == gen &&
					!s.pendingPingAt.IsZero() && time.Since(s.pendingPingAt) >= timeout
				s.mu.Unlock()
				if timedOut {
					s.shutdown(context.DeadlineExceeded)
					s.wire.Close(CloseHostSilent, "keepalive timeout")
					return
				}
			}
			_ = s.pingIfGeneration(gen)
		}
	}
}

func (s *Session) shutdown(cause error) {
	if cause == nil {
		cause = ErrSessionClosed
	}
	if !IsPhoneRevokedError(cause) && !s.isSuperseded() {
		if pe := wirePeerCloseErr(s.wire); IsPhoneRevokedError(pe) {
			cause = pe
		}
	}
	s.mu.Lock()
	if s.closing {
		// If writeLoop locked a local write error while readLoop was still
		// finishing a slow peer Close handler, preserve and deliver an
		// authoritative peer 4403 revocation once readLoop returns it.
		if IsPhoneRevokedError(cause) && !IsPhoneRevokedError(s.closeErr) && !s.isSuperseded() {
			s.closeErr = cause
			onRevoked := s.onRevoked
			s.mu.Unlock()
			if onRevoked != nil {
				onRevoked(cause)
			}
			return
		}
		s.mu.Unlock()
		return
	}
	s.closing = true
	s.closeErr = cause
	streams := make([]*clientStream, 0, len(s.streams))
	for _, st := range s.streams {
		streams = append(streams, st)
	}
	s.streams = make(map[uint32]*clientStream)
	onRevoked := s.onRevoked
	onClosed := s.onClosed
	s.mu.Unlock()

	func() {
		if s.onClosedDone != nil {
			defer close(s.onClosedDone)
		}
		if onClosed != nil {
			onClosed(s)
		}
	}()
	if onRevoked != nil && IsPhoneRevokedError(cause) {
		onRevoked(cause)
	}
	s.cancel(cause)
	for _, st := range streams {
		st.abort(cause)
	}
}

func (s *Session) writeLoop() {
	pingFrame, _ := EncodeFrame(FrameControl, ControlStream, []byte(`{"type":"ping"}`))
	for {
		if s.ctx.Err() != nil {
			return
		}
		var (
			plaintext []byte
			pingGen   uint64
			isPing    bool
		)
		select {
		case plaintext = <-s.urgent:
		case <-s.pongCh:
			plaintext = controlPongFrame
		case pingGen = <-s.keepaliveCh:
			isPing = true
		default:
			select {
			case <-s.ctx.Done():
				return
			case plaintext = <-s.urgent:
			case <-s.pongCh:
				plaintext = controlPongFrame
			case pingGen = <-s.keepaliveCh:
				isPing = true
			case plaintext = <-s.out:
			}
		}
		if isPing {
			s.pingWriteMu.Lock()
			s.mu.Lock()
			if s.closing || s.suspended || s.suspendGen != pingGen {
				s.mu.Unlock()
				s.pingWriteMu.Unlock()
				continue
			}
			if s.pendingPingAt.IsZero() {
				s.pendingPingAt = time.Now()
			}
			s.mu.Unlock()
			ciphertext, err := s.send.Encrypt(nil, nil, pingFrame)
			if err != nil {
				s.pingWriteMu.Unlock()
				s.shutdown(fmt.Errorf("encrypt frame: %w", err))
				return
			}
			ctx, cancel := context.WithTimeout(s.ctx, keepalivePingWriteTimeout)
			err = s.wire.Write(ctx, ciphertext)
			cancel()
			s.pingWriteMu.Unlock()
			if err != nil {
				s.shutdownFromWriteErr(err)
				return
			}
			continue
		}
		ciphertext, err := s.send.Encrypt(nil, nil, plaintext)
		if err != nil {
			s.shutdown(fmt.Errorf("encrypt frame: %w", err))
			return
		}
		ctx, cancel := context.WithTimeout(s.ctx, defaultWriteTimeout)
		err = s.wire.Write(ctx, ciphertext)
		cancel()
		if err != nil {
			s.shutdownFromWriteErr(err)
			return
		}
	}
}

func (s *Session) shutdownFromWriteErr(err error) {
	// Immediately honor a peer Close frame already recorded by WSWire's
	// SetCloseHandler before waiting on any timer (0ms latency even if the
	// Close-ack handler itself takes >50ms).
	if pe := wirePeerCloseErr(s.wire); pe != nil {
		s.shutdown(pe)
		return
	}
	peerSeen := wirePeerCloseSeen(s.wire)
	// Otherwise give readLoop a brief bounded window to observe a buffered peer
	// Close frame (e.g. 4403 PHONE_REMOVED / PHONE_UNKNOWN) before canceling
	// s.ctx with a local write error.
	timer := time.NewTimer(50 * time.Millisecond)
	defer timer.Stop()
	select {
	case <-s.ctx.Done():
		return
	case <-peerSeen:
		if pe := wirePeerCloseErr(s.wire); pe != nil {
			s.shutdown(pe)
			return
		}
		s.shutdown(fmt.Errorf("write frame: %w", err))
	case <-timer.C:
		if pe := wirePeerCloseErr(s.wire); pe != nil {
			s.shutdown(pe)
			return
		}
		s.shutdown(fmt.Errorf("write frame: %w", err))
	}
}

func (s *Session) readLoop() error {
	for {
		ciphertext, err := s.wire.Read(s.ctx)
		if err != nil {
			return err
		}
		plaintext, err := s.recv.Decrypt(nil, nil, ciphertext)
		if err != nil {
			return fmt.Errorf("decrypt frame: %w", err)
		}
		f, err := DecodeFrame(plaintext)
		if err != nil {
			return err
		}
		if err := s.handleFrame(f); err != nil {
			return err
		}
	}
}

func (s *Session) handleFrame(f Frame) error {
	if f.Stream == ControlStream {
		if f.Kind != FrameControl {
			return ErrMalformedFrame
		}
		var msg ControlMessage
		if err := json.Unmarshal(f.Payload, &msg); err != nil {
			return ErrMalformedFrame
		}
		switch msg.Type {
		case "ping":
			// Coalesce pong replies through a 1-slot channel served by writeLoop
			// instead of spawning an unbounded goroutine per control ping.
			select {
			case s.pongCh <- struct{}{}:
			default:
			}
		case "pong":
			s.recordPong()
		case "approved":
			s.markApproved()
		}
		return nil
	}
	st := s.lookupStream(f.Stream)
	if st == nil {
		return nil
	}
	switch f.Kind {
	case FrameResponse:
		var head ResponseHead
		if err := json.Unmarshal(f.Payload, &head); err != nil {
			st.abort(ErrMalformedFrame)
			s.removeStream(f.Stream)
			return ErrMalformedFrame
		}
		st.deliverResponse(head)
	case FrameData:
		if err := st.deliverDataOwned(f.Payload); err != nil {
			s.removeStream(f.Stream)
			s.sendResetAsync(f.Stream, "RECV_BUFFER_OVERFLOW")
		}
	case FrameEnd:
		st.deliverEOF()
		s.removeStream(f.Stream)
	case FrameReset:
		var reset ResetPayload
		_ = json.Unmarshal(f.Payload, &reset)
		code := strings.TrimSpace(reset.Code)
		if code == "" {
			code = "RESET"
		}
		st.abort(&StreamResetError{Code: code})
		s.removeStream(f.Stream)
	case FrameWindow:
		inc, err := DecodeWindow(f.Payload)
		if err != nil {
			return err
		}
		st.addWindow(inc)
	default:
		// Ignore optional socket/text frames for now unless a stream expects them.
	}
	return nil
}

func (s *Session) markApproved() {
	s.mu.Lock()
	wasPending := s.pending
	s.pending = false
	s.confirmationCode = ""
	cb := s.onApproved
	s.mu.Unlock()
	s.approvedOnce.Do(func() { close(s.approvedCh) })
	if wasPending && cb != nil {
		go cb()
	}
}

func (s *Session) enqueue(ctx context.Context, queue chan []byte, kind FrameType, streamID uint32, payload []byte) error {
	if s.ctx.Err() != nil {
		return context.Cause(s.ctx)
	}
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	encoded, err := EncodeFrame(kind, streamID, payload)
	if err != nil {
		return err
	}
	select {
	case queue <- encoded:
		return nil
	case <-ctx.Done():
		return context.Cause(ctx)
	case <-s.ctx.Done():
		return context.Cause(s.ctx)
	}
}

func (s *Session) openStream(reqCtx context.Context) (*clientStream, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closing {
		if s.closeErr != nil {
			return nil, s.closeErr
		}
		return nil, ErrSessionClosed
	}
	if len(s.streams) >= MaxOpenStreams {
		return nil, &StreamResetError{Code: "TOO_MANY_STREAMS"}
	}
	id := s.nextStreamID
	s.nextStreamID += 2
	st := newClientStream(reqCtx, s, id)
	s.streams[id] = st
	return st, nil
}

func (s *Session) lookupStream(id uint32) *clientStream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[id]
}

func (s *Session) removeStream(id uint32) {
	s.mu.Lock()
	delete(s.streams, id)
	s.mu.Unlock()
}

// RoundTrip sends req over a fresh encrypted odd-numbered stream and returns
// the streamed HTTP response.
func (s *Session) RoundTrip(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil {
		return nil, errors.New("request or URL is nil")
	}
	reqCtx := req.Context()
	if err := reqCtx.Err(); err != nil {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, context.Cause(reqCtx)
	}

	st, err := s.openStream(reqCtx)
	if err != nil {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, err
	}

	path := req.URL.RequestURI()
	if path == "" || !strings.HasPrefix(path, "/") {
		path = "/" + strings.TrimLeft(path, "/")
	}
	method := req.Method
	if method == "" {
		method = http.MethodGet
	}
	headers := make(map[string][]string, len(req.Header))
	for name, vals := range req.Header {
		headers[name] = append([]string(nil), vals...)
	}
	headBytes, err := json.Marshal(RequestHead{
		Method:  method,
		Path:    path,
		Headers: headers,
	})
	if err != nil {
		s.removeStream(st.id)
		st.abort(err)
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, err
	}
	if err := s.enqueue(reqCtx, s.out, FrameRequest, st.id, headBytes); err != nil {
		s.removeStream(st.id)
		st.abort(err)
		if req.Body != nil {
			_ = req.Body.Close()
		}
		return nil, err
	}

	// Send request body respecting the gateway's 256 KiB stream flow-control window.
	if req.Body != nil && req.Body != http.NoBody {
		go s.sendRequestBody(reqCtx, st, req.Body)
	} else {
		if req.Body != nil {
			_ = req.Body.Close()
		}
		if err := s.enqueue(reqCtx, s.out, FrameEnd, st.id, nil); err != nil {
			s.removeStream(st.id)
			st.abort(err)
			if reqCtx.Err() != nil {
				s.sendResetAsync(st.id, "CANCELED")
			}
			return nil, err
		}
	}

	head, err := st.waitResponse(reqCtx)
	if err != nil {
		s.removeStream(st.id)
		st.abort(err)
		if reqCtx.Err() != nil {
			s.sendResetAsync(st.id, "CANCELED")
		}
		return nil, err
	}

	respHeaders := make(http.Header, len(head.Headers))
	for name, vals := range head.Headers {
		for _, v := range vals {
			respHeaders.Add(name, v)
		}
	}
	body := newStreamBodyReader(reqCtx, s, st)
	statusText := http.StatusText(head.Status)
	statusLine := fmt.Sprintf("%d", head.Status)
	if statusText != "" {
		statusLine = fmt.Sprintf("%d %s", head.Status, statusText)
	}
	return &http.Response{
		Status:        statusLine,
		StatusCode:    head.Status,
		Proto:         "HTTP/1.1",
		ProtoMajor:    1,
		ProtoMinor:    1,
		Header:        respHeaders,
		Body:          body,
		ContentLength: -1,
		Request:       req,
	}, nil
}

func (s *Session) sendRequestBody(reqCtx context.Context, st *clientStream, body io.ReadCloser) {
	var closeOnce sync.Once
	closeBody := func() {
		closeOnce.Do(func() {
			_ = body.Close()
		})
	}
	defer closeBody()

	if st.ctx.Err() != nil || (reqCtx != nil && reqCtx.Err() != nil) {
		return
	}

	// Close req.Body deterministically whenever the stream or request context
	// terminates early so a blocked body.Read unblocks promptly instead of
	// leaking the upload goroutine. sync.Once prevents double-close and ensures
	// Close completes before sendRequestBody returns.
	stopStream := context.AfterFunc(st.ctx, closeBody)
	defer stopStream()

	if reqCtx != nil {
		stopReq := context.AfterFunc(reqCtx, closeBody)
		defer stopReq()
	}

	buf := make([]byte, DataChunk)
	for {
		if st.ctx.Err() != nil || (reqCtx != nil && reqCtx.Err() != nil) {
			return
		}
		n, readErr := body.Read(buf)
		if n > 0 {
			if st.ctx.Err() != nil || (reqCtx != nil && reqCtx.Err() != nil) {
				return
			}
			chunk := buf[:n]
			for len(chunk) > 0 {
				allowed, err := st.takeWindow(reqCtx, len(chunk))
				if err != nil {
					if !errors.Is(err, io.EOF) && reqCtx != nil && reqCtx.Err() != nil {
						s.sendResetAsync(st.id, "CANCELED")
					}
					return
				}
				part := append([]byte(nil), chunk[:allowed]...)
				if err := s.enqueue(st.ctx, s.out, FrameData, st.id, part); err != nil {
					return
				}
				chunk = chunk[allowed:]
			}
		}
		if readErr == io.EOF {
			if st.ctx.Err() == nil && (reqCtx == nil || reqCtx.Err() == nil) {
				_ = s.enqueue(st.ctx, s.out, FrameEnd, st.id, nil)
			}
			return
		}
		if readErr != nil {
			if st.ctx.Err() == nil && (reqCtx == nil || reqCtx.Err() == nil) {
				s.sendResetAsync(st.id, "BODY_READ_ERROR")
			}
			return
		}
	}
}

func (s *Session) sendResetAsync(streamID uint32, code string) {
	if s.ctx.Err() != nil {
		return
	}
	encoded, err := json.Marshal(ResetPayload{Code: code})
	if err != nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(s.ctx, 2*time.Second)
		defer cancel()
		_ = s.enqueue(ctx, s.urgent, FrameReset, streamID, encoded)
	}()
}

type clientStream struct {
	session *Session
	id      uint32
	ctx     context.Context
	cancel  context.CancelCauseFunc

	respReady chan struct{}
	respHead  ResponseHead

	mu            sync.Mutex
	cond          *sync.Cond
	respDelivered bool
	chunks        [][]byte
	chunkHead     int
	leftover      []byte
	bufferedBytes int
	maxRecvBytes  int
	eof           bool
	err           error
	sendWindow    int64
}

func newClientStream(reqCtx context.Context, s *Session, id uint32) *clientStream {
	ctx, cancel := context.WithCancelCause(s.ctx)
	maxRecv := DefaultMaxStreamRecvBuffer
	if s != nil && s.maxStreamRecvBytes > 0 {
		maxRecv = s.maxStreamRecvBytes
	}
	st := &clientStream{
		session:      s,
		id:           id,
		ctx:          ctx,
		cancel:       cancel,
		respReady:    make(chan struct{}),
		maxRecvBytes: maxRecv,
		sendWindow:   StreamWindow,
	}
	st.cond = sync.NewCond(&st.mu)
	var stopReq func() bool
	if reqCtx != nil {
		stopReq = context.AfterFunc(reqCtx, func() {
			st.mu.Lock()
			st.cond.Broadcast()
			st.mu.Unlock()
		})
	}
	context.AfterFunc(ctx, func() {
		if stopReq != nil {
			_ = stopReq()
		}
		st.mu.Lock()
		st.cond.Broadcast()
		st.mu.Unlock()
	})
	return st
}

func (st *clientStream) deliverResponse(head ResponseHead) {
	st.mu.Lock()
	if st.respDelivered || st.eof || st.err != nil {
		st.mu.Unlock()
		return
	}
	st.respDelivered = true
	st.respHead = head
	close(st.respReady)
	st.mu.Unlock()
}

func (st *clientStream) waitResponse(reqCtx context.Context) (ResponseHead, error) {
	select {
	case <-st.respReady:
		return st.respHead, nil
	case <-st.ctx.Done():
		st.mu.Lock()
		err := st.err
		st.mu.Unlock()
		if err != nil {
			return ResponseHead{}, err
		}
		return ResponseHead{}, context.Cause(st.ctx)
	case <-reqCtx.Done():
		return ResponseHead{}, context.Cause(reqCtx)
	}
}

func (st *clientStream) clearChunksLocked() {
	clear(st.chunks)
	st.chunks = nil
	st.chunkHead = 0
	st.leftover = nil
	st.bufferedBytes = 0
}

func (st *clientStream) deliverData(payload []byte) error {
	if len(payload) == 0 {
		return nil
	}
	return st.deliverDataOwned(append([]byte(nil), payload...))
}

func (st *clientStream) deliverDataOwned(payload []byte) error {
	if len(payload) == 0 {
		return nil
	}
	st.mu.Lock()
	if st.eof || st.err != nil {
		st.mu.Unlock()
		return nil
	}
	limit := st.maxRecvBytes
	if limit <= 0 {
		limit = DefaultMaxStreamRecvBuffer
	}
	queued := len(st.chunks) - st.chunkHead
	if len(st.leftover) > 0 {
		queued++
	}
	if queued >= maxStreamRecvChunks || len(payload) > limit-st.bufferedBytes {
		st.err = ErrStreamRecvBufferExceeded
		st.clearChunksLocked()
		st.cond.Broadcast()
		st.mu.Unlock()
		st.cancel(ErrStreamRecvBufferExceeded)
		return ErrStreamRecvBufferExceeded
	}
	st.chunks = append(st.chunks, payload)
	st.bufferedBytes += len(payload)
	st.cond.Broadcast()
	st.mu.Unlock()
	return nil
}

func (st *clientStream) deliverEOF() {
	st.mu.Lock()
	if !st.respDelivered && st.err == nil {
		st.err = io.ErrUnexpectedEOF
		st.eof = true
		st.clearChunksLocked()
		st.cond.Broadcast()
		st.mu.Unlock()
		st.cancel(io.ErrUnexpectedEOF)
		return
	}
	st.eof = true
	st.cond.Broadcast()
	st.mu.Unlock()
}

func (st *clientStream) abort(cause error) {
	st.mu.Lock()
	if st.err == nil {
		st.err = cause
	}
	st.clearChunksLocked()
	st.cond.Broadcast()
	st.mu.Unlock()
	st.cancel(cause)
}

func (st *clientStream) finish(cause error) {
	if cause == nil {
		cause = io.EOF
	}
	st.cancel(cause)
}

func (st *clientStream) addWindow(increment uint32) {
	if increment == 0 {
		return
	}
	st.mu.Lock()
	inc := int64(increment)
	if inc > math.MaxInt64-st.sendWindow {
		st.sendWindow = math.MaxInt64
	} else {
		st.sendWindow += inc
	}
	st.cond.Broadcast()
	st.mu.Unlock()
}

func (st *clientStream) takeWindow(reqCtx context.Context, want int) (int, error) {
	st.mu.Lock()
	defer st.mu.Unlock()
	for st.sendWindow <= 0 && !st.eof && st.err == nil {
		if reqCtx != nil && reqCtx.Err() != nil {
			return 0, context.Cause(reqCtx)
		}
		if st.ctx.Err() != nil {
			return 0, context.Cause(st.ctx)
		}
		st.cond.Wait()
	}
	if st.err != nil {
		return 0, st.err
	}
	if st.eof {
		return 0, io.EOF
	}
	if reqCtx != nil && reqCtx.Err() != nil {
		return 0, context.Cause(reqCtx)
	}
	if st.ctx.Err() != nil {
		return 0, context.Cause(st.ctx)
	}
	take := want
	if int64(take) > st.sendWindow {
		take = int(st.sendWindow)
	}
	st.sendWindow -= int64(take)
	return take, nil
}

func (st *clientStream) popChunkLocked() []byte {
	chunk := st.chunks[st.chunkHead]
	st.chunks[st.chunkHead] = nil
	st.chunkHead++
	if st.chunkHead == len(st.chunks) {
		if cap(st.chunks) > 64 {
			st.chunks = nil
		} else {
			st.chunks = st.chunks[:0]
		}
		st.chunkHead = 0
	} else if st.chunkHead >= 32 && st.chunkHead*2 >= len(st.chunks) {
		n := copy(st.chunks, st.chunks[st.chunkHead:])
		clear(st.chunks[n:])
		st.chunks = st.chunks[:n]
		st.chunkHead = 0
	}
	return chunk
}

func (st *clientStream) nextChunk() ([]byte, error) {
	st.mu.Lock()
	for len(st.leftover) == 0 && st.chunkHead >= len(st.chunks) && !st.eof && st.err == nil {
		st.cond.Wait()
	}
	if len(st.leftover) > 0 {
		chunk := st.leftover
		st.leftover = nil
		st.bufferedBytes -= len(chunk)
		st.mu.Unlock()
		return chunk, nil
	}
	if st.chunkHead < len(st.chunks) {
		chunk := st.popChunkLocked()
		st.bufferedBytes -= len(chunk)
		st.mu.Unlock()
		return chunk, nil
	}
	err := st.err
	eof := st.eof
	st.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if eof {
		return nil, io.EOF
	}
	return nil, io.EOF
}

func (st *clientStream) readInto(p []byte) (int, error) {
	st.mu.Lock()
	for len(st.leftover) == 0 && st.chunkHead >= len(st.chunks) && !st.eof && st.err == nil {
		st.cond.Wait()
	}
	if len(st.leftover) == 0 && st.chunkHead < len(st.chunks) {
		st.leftover = st.popChunkLocked()
	}
	if len(st.leftover) > 0 {
		n := copy(p, st.leftover)
		st.leftover = st.leftover[n:]
		if len(st.leftover) == 0 {
			st.leftover = nil
		}
		st.bufferedBytes -= n
		st.mu.Unlock()
		return n, nil
	}
	err := st.err
	eof := st.eof
	st.mu.Unlock()
	if err != nil {
		return 0, err
	}
	if eof {
		return 0, io.EOF
	}
	return 0, io.EOF
}

type streamBodyReader struct {
	session   *Session
	stream    *clientStream
	reqCtx    context.Context
	stopMu    sync.Mutex
	stopCtx   func() bool
	closeOnce sync.Once
}

func newStreamBodyReader(reqCtx context.Context, s *Session, st *clientStream) *streamBodyReader {
	r := &streamBodyReader{session: s, stream: st, reqCtx: reqCtx}
	if reqCtx != nil {
		// Hold stopMu across context.AfterFunc assignment so an already-canceled
		// reqCtx callback cannot race reading r.stopCtx inside abortAndReset.
		r.stopMu.Lock()
		r.stopCtx = context.AfterFunc(reqCtx, func() {
			r.abortAndReset(context.Cause(reqCtx), "CANCELED")
		})
		r.stopMu.Unlock()
	}
	return r
}

func (r *streamBodyReader) stopContextWatch() {
	r.stopMu.Lock()
	stop := r.stopCtx
	r.stopCtx = nil
	r.stopMu.Unlock()
	if stop != nil {
		_ = stop()
	}
}

func (r *streamBodyReader) Read(p []byte) (int, error) {
	n, err := r.stream.readInto(p)
	if err != nil {
		r.stopContextWatch()
		r.stream.finish(err)
		return 0, err
	}
	return n, nil
}

func (r *streamBodyReader) abortAndReset(cause error, code string) {
	r.closeOnce.Do(func() {
		r.stopContextWatch()
		r.stream.mu.Lock()
		finished := r.stream.eof || r.stream.err != nil
		if finished {
			r.stream.clearChunksLocked()
		}
		r.stream.mu.Unlock()
		r.session.removeStream(r.stream.id)
		if !finished {
			r.stream.abort(cause)
			r.session.sendResetAsync(r.stream.id, code)
		} else {
			r.stream.finish(cause)
		}
	})
}

func (r *streamBodyReader) Close() error {
	cause := error(io.EOF)
	if r.reqCtx != nil && r.reqCtx.Err() != nil {
		cause = context.Cause(r.reqCtx)
	}
	r.abortAndReset(cause, "CANCELED")
	return nil
}
