package mobilegateway

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
	"golang.org/x/crypto/curve25519"
)

const (
	// relayMaxMessage and relayMaxControlBytes match the Relay's per-message limits.
	relayMaxMessage      = 70000
	relayMaxControlBytes = 4096
	// relaySilenceTimeout matches the Relay's 60-second silence timeout
	// (pings every 20s) so a half-open control or spare
	// socket times out and releases its slot instead of hanging indefinitely.
	relaySilenceTimeout = 60 * time.Second
)

// tcpNotSentLowatBytes caps unsent bytes queued in the kernel TCP send buffer
// on Darwin and Linux so control and interactive frames never sit behind
// megabytes of buffered bulk download data, and backpressure surfaces early.
const tcpNotSentLowatBytes = 128 * 1024

var errPongClosed = errors.New("wsWire closed before writing pong")

// wsWire adapts a gorilla WebSocket to wire. WebSocket pings are coalesced and
// answered on a dedicated connection-scoped goroutine so slow Pong writes can
// never block ReadMessage, control handling, or session shutdown.
type wsWire struct {
	conn      *websocket.Conn
	sock      networkactivity.Socket
	writeMu   sync.Mutex
	closeOnce sync.Once
	closed    chan struct{}

	pongMu      sync.Mutex
	pongPending bool
	pongData    []byte
	pongSignal  chan struct{}
	pongErr     error
	pongFailed  bool
	pongDone    chan struct{}
}

func unwrapTCPConn(conn net.Conn) *net.TCPConn {
	for conn != nil {
		if tcp, ok := conn.(*net.TCPConn); ok {
			return tcp
		}
		unwrapper, ok := conn.(interface{ NetConn() net.Conn })
		if !ok {
			return nil
		}
		next := unwrapper.NetConn()
		if next == conn {
			return nil
		}
		conn = next
	}
	return nil
}

func newWSWire(conn *websocket.Conn) *wsWire {
	return newWSWireWithSocket(conn, networkactivity.Socket{})
}

func newWSWireWithSocket(conn *websocket.Conn, sock networkactivity.Socket) *wsWire {
	conn.SetReadLimit(relayMaxMessage)
	if tcp := unwrapTCPConn(conn.NetConn()); tcp != nil {
		_ = setTCPNotSentLowat(tcp, tcpNotSentLowatBytes)
	}
	w := &wsWire{sock: sock,
		conn:       conn,
		closed:     make(chan struct{}),
		pongSignal: make(chan struct{}, 1),
		pongDone:   make(chan struct{}),
	}
	// Replace gorilla's default synchronous 1-second ping writeWait: enqueue
	// one coalesced Pong without touching the socket on the read goroutine so
	// TCP backpressure cannot stall reads, resets, or shutdown.
	conn.SetPingHandler(func(data string) error {
		w.pongMu.Lock()
		if w.pongErr != nil {
			err := w.pongErr
			w.pongMu.Unlock()
			return err
		}
		w.pongData = append(w.pongData[:0], data...)
		w.pongPending = true
		w.pongMu.Unlock()
		select {
		case w.pongSignal <- struct{}{}:
		default:
		}
		return nil
	})
	go w.pongLoop()
	return w
}

func (w *wsWire) pongLoop() {
	defer close(w.pongDone)
	for {
		select {
		case <-w.closed:
			return
		case <-w.pongSignal:
		}
		w.pongMu.Lock()
		if !w.pongPending {
			w.pongMu.Unlock()
			continue
		}
		data := append([]byte(nil), w.pongData...)
		w.pongPending = false
		w.pongMu.Unlock()
		if err := w.writePong(data); err != nil {
			if errors.Is(err, errPongClosed) {
				return
			}
			w.pongMu.Lock()
			w.pongFailed = true
			select {
			case <-w.closed:
				w.pongMu.Unlock()
				return
			default:
			}
			if w.pongErr == nil {
				w.pongErr = err
			}
			w.pongMu.Unlock()
			// Surface dead-socket Pong write failures to Read/Write instead of
			// silently dropping them.
			_ = w.conn.Close()
			return
		}
	}
}

func (w *wsWire) writePong(data []byte) error {
	select {
	case <-w.closed:
		return errPongClosed
	default:
	}
	netConn := w.conn.NetConn()
	var (
		writeDone chan struct{}
		afterDone chan struct{}
	)
	if netConn != nil {
		writeDone = make(chan struct{})
		afterDone = make(chan struct{})
		go func() {
			defer close(afterDone)
			select {
			case <-writeDone:
				return
			case <-w.closed:
			}
			_ = netConn.SetWriteDeadline(time.Now())
			ticker := time.NewTicker(10 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-writeDone:
					return
				case <-ticker.C:
					_ = netConn.SetWriteDeadline(time.Now())
				}
			}
		}()
	}
	err := w.conn.WriteControl(websocket.PongMessage, data, deadline(sessionWriteTimeout))
	if writeDone != nil {
		close(writeDone)
		<-afterDone
	}
	return err
}

func (w *wsWire) pongError() error {
	w.pongMu.Lock()
	defer w.pongMu.Unlock()
	return w.pongErr
}

func (w *wsWire) Read(ctx context.Context) ([]byte, error) {
	if err := w.pongError(); err != nil {
		return nil, err
	}
	if d, ok := ctx.Deadline(); ok {
		_ = w.conn.SetReadDeadline(d)
	} else {
		_ = w.conn.SetReadDeadline(time.Time{})
	}
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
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
		kind, message, err := w.conn.ReadMessage()
		if err != nil {
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			if perr := w.pongError(); perr != nil {
				return nil, perr
			}
			// The network poller can run before the context timer at the same deadline.
			var timeout net.Error
			if deadline, ok := ctx.Deadline(); ok && !time.Now().Before(deadline) && errors.As(err, &timeout) && timeout.Timeout() {
				<-ctx.Done()
				return nil, context.Cause(ctx)
			}
			return nil, err
		}
		if kind == websocket.BinaryMessage {
			w.sock.Frame(0, len(message))
			return message, nil
		}
	}
}

// readWithIdleTimeout reads the next binary message while enforcing an idle
// read deadline renewed by WebSocket pings from the peer (used for idle Relay
// spare sockets). If neither a binary message nor a ping arrives within idle,
// it returns context.DeadlineExceeded so a half-open socket cannot hang.
func (w *wsWire) readWithIdleTimeout(ctx context.Context, idle time.Duration) ([]byte, error) {
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	var (
		deadlineMu sync.Mutex
		canceled   bool
	)
	refreshDeadline := func() {
		deadlineMu.Lock()
		defer deadlineMu.Unlock()
		if canceled {
			return
		}
		if idle > 0 {
			_ = w.conn.SetReadDeadline(deadline(idle))
		} else {
			_ = w.conn.SetReadDeadline(time.Time{})
		}
	}
	refreshDeadline()

	pongTimeout := 5 * time.Second
	if idle > 0 && idle < pongTimeout {
		pongTimeout = idle
	}
	// The spare becomes an active wire after its first frame. Restore its
	// asynchronous Ping handler when the idle read ends.
	activePing := w.conn.PingHandler()
	w.conn.SetPingHandler(func(data string) error {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		refreshDeadline()
		err := w.conn.WriteControl(websocket.PongMessage, []byte(data), deadline(pongTimeout))
		if errors.Is(err, websocket.ErrCloseSent) {
			return nil
		}
		return err
	})
	defer w.conn.SetPingHandler(activePing)

	afterDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(afterDone)
		deadlineMu.Lock()
		canceled = true
		_ = w.conn.SetReadDeadline(time.Now())
		deadlineMu.Unlock()
	})
	defer func() {
		if !stop() {
			<-afterDone
		}
		_ = w.conn.SetReadDeadline(time.Time{})
	}()

	for {
		kind, message, err := w.conn.ReadMessage()
		if err != nil {
			if ctx.Err() != nil {
				return nil, context.Cause(ctx)
			}
			var netErr net.Error
			if idle > 0 && errors.As(err, &netErr) && netErr.Timeout() {
				return nil, context.DeadlineExceeded
			}
			return nil, err
		}
		if kind == websocket.BinaryMessage {
			w.sock.Frame(0, len(message))
			return message, nil
		}
	}
}

func (w *wsWire) Write(ctx context.Context, message []byte) error {
	if ctx.Err() != nil {
		return context.Cause(ctx)
	}
	w.writeMu.Lock()
	defer w.writeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return context.Cause(ctx)
	}
	if d, ok := ctx.Deadline(); ok {
		_ = w.conn.SetWriteDeadline(d)
	} else {
		_ = w.conn.SetWriteDeadline(time.Time{})
	}
	netConn := w.conn.NetConn()
	var (
		writeDone chan struct{}
		afterDone chan struct{}
		stop      func() bool
	)
	if netConn != nil {
		writeDone = make(chan struct{})
		afterDone = make(chan struct{})
		stop = context.AfterFunc(ctx, func() {
			defer close(afterDone)
			_ = netConn.SetWriteDeadline(time.Now())
			ticker := time.NewTicker(10 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-writeDone:
					return
				case <-ticker.C:
					_ = netConn.SetWriteDeadline(time.Now())
				}
			}
		})
	}
	err := w.conn.WriteMessage(websocket.BinaryMessage, message)
	if stop != nil {
		close(writeDone)
		if !stop() {
			<-afterDone
		}
	}
	if err != nil {
		if ctx.Err() != nil {
			return context.Cause(ctx)
		}
		return err
	}
	w.sock.Frame(len(message), 0)
	return nil
}

func (w *wsWire) pongWriteFailed() bool {
	w.pongMu.Lock()
	defer w.pongMu.Unlock()
	return w.pongFailed
}

func (w *wsWire) Close(code int, reason string) {
	w.closeOnce.Do(func() {
		close(w.closed)
		<-w.pongDone
		if !w.pongWriteFailed() {
			w.writeMu.Lock()
			_ = w.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), deadline(time.Second))
			w.writeMu.Unlock()
		}
		_ = w.conn.Close()
	})
}

var upgrader = websocket.Upgrader{
	ReadBufferSize: 16 * 1024, WriteBufferSize: 16 * 1024,
	// Every byte after the upgrade is a Noise message bound to this
	// computer's key, so a page in a browser gains nothing by connecting.
	CheckOrigin: func(*http.Request) bool { return true },
}

// serveLAN binds the LAN listener and serves it.
func (g *Gateway) serveLAN(ctx context.Context) {
	listener, err := net.Listen("tcp", g.lanAddress)
	if err != nil {
		host, _, splitErr := net.SplitHostPort(g.lanAddress)
		if splitErr != nil {
			g.logger.Error("mobile.lan_listen_failed", "error", err)
			return
		}
		// The preferred port is taken, for example by a second instance;
		// any free port works because pairing codes carry the real one.
		listener, err = net.Listen("tcp", net.JoinHostPort(host, "0"))
		if err != nil {
			g.logger.Error("mobile.lan_listen_failed", "error", err)
			return
		}
	}
	address := listener.Addr().(*net.TCPAddr)
	if address.IP.IsUnspecified() {
		g.setLANPort(address.Port)
	} else {
		// A listener bound to one address is reachable only there.
		g.setLANEndpoints([]string{"ws://" + address.String()})
	}
	port := address.Port
	g.logger.Info("mobile.lan_listening", "port", port)
	g.ServeLAN(ctx, listener)
}

// ServeLAN answers GET /v1/connect/<host_id> on listener until ctx ends.
func (g *Gateway) ServeLAN(ctx context.Context, listener net.Listener) {
	if ctx.Err() != nil {
		_ = listener.Close()
		return
	}
	serveCtx, serveCancel := context.WithCancel(ctx)
	var (
		serveMu     sync.Mutex
		serveClosed bool
		serveWG     sync.WaitGroup
	)
	mux := http.NewServeMux()
	limits := newLANLimits()
	mux.HandleFunc("GET /v1/connect/{host}", func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("host") != g.HostID() {
			http.NotFound(w, r)
			return
		}
		serveMu.Lock()
		if serveClosed || serveCtx.Err() != nil {
			serveMu.Unlock()
			http.Error(w, "server shutting down", http.StatusServiceUnavailable)
			return
		}
		serveWG.Add(1)
		serveMu.Unlock()
		defer serveWG.Done()
		// Limits apply before the upgrade, so a flood of handshakes costs no
		// WebSocket or key agreement.
		release, ok := limits.admit(r.RemoteAddr)
		if !ok {
			http.Error(w, "too many connections", http.StatusTooManyRequests)
			return
		}
		defer release()
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		sock := networkactivity.NewSourceSocket(
			g.activityLedger,
			networkactivity.Scope{},
			conn.RemoteAddr(),
			hostFromAddr(conn.RemoteAddr()),
			networkactivity.SourceRelay,
			"lan",
		)
		g.serve(serveCtx, newWSWireWithSocket(conn, sock), "lan")
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	afterDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(afterDone)
		_ = server.Close()
	})
	defer func() {
		if !stop() {
			<-afterDone
		}
		serveMu.Lock()
		serveClosed = true
		serveMu.Unlock()
		serveCancel()
		serveWG.Wait()
	}()
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		g.logger.Error("mobile.lan_serve_failed", "error", err)
	}
}

var virtualNonLanInterfacePrefixes = []string{
	"utun",
	"tun",
	"tap",
	"awdl",
	"llw",
	"bridge",
	"br-",
	"anpi",
	"docker",
	"veth",
	"virbr",
	"vmnet",
	"vmenet",
	"vboxnet",
	"cni",
	"podman",
	"tailscale",
	"wg",
}

func isVirtualOrNonLanInterface(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	for _, prefix := range virtualNonLanInterfacePrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

type namedInterfaceAddr struct {
	ifaceName string
	addr      net.Addr
}

// lanURLs lists ws:// origins on every direct IPv4 address of this machine:
// RFC 1918 LAN addresses on physical interfaces first, then RFC 6598
// shared/overlay addresses (100.64.0.0/10, such as Tailscale).
func lanURLs(port int) []string {
	interfaces, err := net.Interfaces()
	if err != nil {
		return []string{}
	}
	var named []namedInterfaceAddr
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		ifaceAddrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range ifaceAddrs {
			named = append(named, namedInterfaceAddr{ifaceName: iface.Name, addr: addr})
		}
	}
	return directURLsFromNamedAddrs(named, port)
}

func isCGNATIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	return ip4 != nil && ip4[0] == 100 && ip4[1] >= 64 && ip4[1] <= 127
}

func isBenchmarkOrProxyTunIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	return ip4 != nil && ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19)
}

func directURLsFromAddrs(addrs []net.Addr, port int) []string {
	named := make([]namedInterfaceAddr, 0, len(addrs))
	for _, addr := range addrs {
		named = append(named, namedInterfaceAddr{addr: addr})
	}
	return directURLsFromNamedAddrs(named, port)
}

func directURLsFromNamedAddrs(addrs []namedInterfaceAddr, port int) []string {
	lan := []string{}
	overlay := []string{}
	seen := map[string]struct{}{}
	portStr := strconv.Itoa(port)
	for _, entry := range addrs {
		ipNet, ok := entry.addr.(*net.IPNet)
		if !ok {
			continue
		}
		ip := ipNet.IP.To4()
		if ip == nil || isBenchmarkOrProxyTunIPv4(ip) {
			continue
		}
		private := ip.IsPrivate()
		cgnat := !private && isCGNATIPv4(ip)
		if !private && !cgnat {
			continue
		}
		if private && isVirtualOrNonLanInterface(entry.ifaceName) {
			continue
		}
		host := ip.String()
		if _, dup := seen[host]; dup {
			continue
		}
		seen[host] = struct{}{}
		origin := "ws://" + net.JoinHostPort(host, portStr)
		if private {
			lan = append(lan, origin)
		} else {
			overlay = append(overlay, origin)
		}
	}
	return append(lan, overlay...)
}

// classifyDirectAddresses splits ws://host:port direct endpoints into private
// LAN (RFC 1918) and shared overlay (RFC 6598 100.64.0.0/10, such as Tailscale)
// IPv4 host addresses, preserving order and deduplicating hosts.
func classifyDirectAddresses(endpoints []string) ([]string, []string) {
	lan := []string{}
	tailscale := []string{}
	seen := map[string]struct{}{}
	for _, raw := range endpoints {
		parsed, err := url.Parse(raw)
		if err != nil {
			continue
		}
		ip := net.ParseIP(parsed.Hostname()).To4()
		if ip == nil {
			continue
		}
		host := ip.String()
		if _, dup := seen[host]; dup {
			continue
		}
		seen[host] = struct{}{}
		switch {
		case ip.IsPrivate():
			lan = append(lan, host)
		case isCGNATIPv4(ip):
			tailscale = append(tailscale, host)
		}
	}
	return lan, tailscale
}

type relayMessage struct {
	Type             string `json:"type"`
	RelayKey         string `json:"relay_key,omitempty"`
	Nonce            string `json:"nonce,omitempty"`
	RelayIdentityKey string `json:"relay_identity_key,omitempty"`
	ChallengeSig     string `json:"challenge_sig,omitempty"`
	HostKey          string `json:"host_key,omitempty"`
	Proof            string `json:"proof,omitempty"`
	Conn             string `json:"conn,omitempty"`
	Ticket           string `json:"ticket,omitempty"`
	Code             string `json:"code,omitempty"`
	// Spares in the hello offers to hold a spare data socket, which a Relay
	// that knows it then requests with "spare" messages.
	Spares bool `json:"spares,omitempty"`
}

// relayProofLabel domain-separates the host proof; the Relay computes the
// same value.
const relayProofLabel = "linger-relay-host/1"

func relayProof(private, relayKey, nonce, hostKey []byte) ([]byte, error) {
	shared, err := curve25519.X25519(private, relayKey)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, shared)
	mac.Write([]byte(relayProofLabel))
	mac.Write(nonce)
	mac.Write(hostKey)
	return mac.Sum(nil), nil
}

// runRelayLink keeps the control link to one Relay node open, redialing with
// jittered backoff, and dials a data socket for every phone it announces.
func (g *Gateway) runRelayLink(ctx context.Context, link *relayLink) {
	attempt := 0
	for ctx.Err() == nil {
		started := time.Now()
		err := g.relayControl(ctx, link)
		link.ready.Store(false)
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > time.Minute {
			attempt = 0
		}
		// Back off gently (up to ~8m) for persistently failing relays (e.g. TLS
		// handshake mismatch or offline hosts) and downgrade repeated identical
		// failures to Debug so teamhub logs are not spammed every few seconds.
		ceiling := time.Second << min(attempt, 9)
		wait := ceiling/2 + rand.N(ceiling/2+1) //nolint:gosec // retry jitter needs no secrecy
		if attempt == 0 || attempt%10 == 0 {
			g.logger.Warn("mobile.relay_disconnected", "relay", link.url, "error", err, "retry_in", wait.String(), "attempt", attempt+1)
		} else {
			g.logger.Debug("mobile.relay_disconnected", "relay", link.url, "error", err, "retry_in", wait.String(), "attempt", attempt+1)
		}
		attempt++
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func relayEndpoint(base, path string) (string, error) {
	parsed, err := url.Parse(strings.TrimRight(base, "/"))
	if err != nil {
		return "", err
	}
	switch parsed.Scheme {
	case "wss", "ws":
	default:
		return "", fmt.Errorf("relay URL scheme %q is not ws or wss", parsed.Scheme)
	}
	return parsed.String() + path, nil
}

func (g *Gateway) relayControl(ctx context.Context, link *relayLink) error {
	base := link.url
	endpoint, err := relayEndpoint(base, "/v1/host")
	if err != nil {
		return err
	}
	if g.IsAirGapped() {
		g.recordRelayBlocked("control", hostFromURL(endpoint))
		return networkactivity.ErrBlocked
	}
	var headers http.Header
	if tok := strings.TrimSpace(link.authToken); tok != "" {
		headers = http.Header{"Authorization": []string{"Bearer " + tok}}
	}
	conn, err := g.dialRelayEndpoint(ctx, link, endpoint, "control", headers)
	if err != nil {
		return err
	}
	controlSock := networkactivity.NewSourceSocket(
		g.activityLedger,
		networkactivity.Scope{},
		conn.RemoteAddr(),
		hostFromURL(endpoint),
		networkactivity.SourceRelay,
		"control",
	)
	// Data sockets belong to this control connection: when it ends, spares
	// waiting on it close and no announced phone is still dialed.
	var dataWG sync.WaitGroup
	defer dataWG.Wait()
	defer conn.Close()
	conn.SetReadLimit(relayMaxControlBytes)
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	afterDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(afterDone)
		_ = conn.Close()
	})
	defer func() {
		if !stop() {
			<-afterDone
		}
	}()
	var spareHeld atomic.Bool
	dataSlots := make(chan struct{}, maxRelayDataSockets)
	withSlot := func(run func()) bool {
		select {
		case dataSlots <- struct{}{}:
		default:
			g.logger.Warn("mobile.relay_data_refused", "relay", base, "reason", "too_many_sockets")
			return false
		}
		dataWG.Add(1)
		go func() {
			defer dataWG.Done()
			defer func() { <-dataSlots }()
			run()
		}()
		return true
	}
	alive := func() { _ = conn.SetReadDeadline(deadline(relaySilenceTimeout)) }
	alive()
	conn.SetPingHandler(func(data string) error {
		alive()
		return conn.WriteControl(websocket.PongMessage, []byte(data), deadline(5*time.Second))
	})
	var writeMu sync.Mutex
	send := func(message relayMessage) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		encoded, marshalErr := json.Marshal(message)
		if marshalErr != nil {
			return marshalErr
		}
		_ = conn.SetWriteDeadline(deadline(writeTimeout))
		if writeErr := conn.WriteMessage(websocket.TextMessage, encoded); writeErr != nil {
			return writeErr
		}
		controlSock.Frame(len(encoded), 0)
		return nil
	}
	for {
		_, rawMessage, err := conn.ReadMessage()
		if err != nil {
			return err
		}
		controlSock.Frame(0, len(rawMessage))
		var message relayMessage
		if err := json.Unmarshal(rawMessage, &message); err != nil {
			return err
		}
		alive()
		switch message.Type {
		case "challenge":
			relayKey, err1 := base64.RawURLEncoding.DecodeString(message.RelayKey)
			nonce, err2 := base64.RawURLEncoding.DecodeString(message.Nonce)
			if err1 != nil || err2 != nil || len(relayKey) != 32 || len(nonce) < 16 {
				return errors.New("relay sent a malformed challenge")
			}
			// Verify the Relay's static Ed25519 identity signature BEFORE
			// computing or sending the host proof so an unauthenticated MITM
			// cannot harvest a valid host proof or hijack this host's slot.
			if err := verifyRelayChallenge(endpoint, link.staticPublicKey, relayKey, nonce, message.RelayIdentityKey, message.ChallengeSig); err != nil {
				return err
			}
			proof, err := relayProof(g.key.pair.Private, relayKey, nonce, g.key.pair.Public)
			if err != nil {
				return err
			}
			if err := send(relayMessage{
				Type:    "hello",
				HostKey: base64.RawURLEncoding.EncodeToString(g.key.pair.Public),
				Proof:   base64.RawURLEncoding.EncodeToString(proof),
				Spares:  true,
			}); err != nil {
				return err
			}
		case "ready":
			link.ready.Store(true)
			g.logger.Info("mobile.relay_connected", "relay", base, "host_id", g.HostID())
		case "open":
			_ = withSlot(func() { g.dialRelayData(ctx, link, message.Conn, message.Ticket) })
		case "spare":
			// One spare at a time; a Relay asking for more is ignored.
			if !spareHeld.CompareAndSwap(false, true) {
				continue
			}
			if !withSlot(func() { g.holdRelaySpare(ctx, link, message.Conn, message.Ticket, &spareHeld) }) {
				spareHeld.Store(false)
			}
		case "error":
			return fmt.Errorf("relay refused the host: %s", message.Code)
		case "revoke":
			return errors.New("relay revoked this host")
		}
	}
}

func (g *Gateway) dialRelayData(ctx context.Context, link *relayLink, connID, ticket string) {
	wire := g.dialRelaySocket(ctx, link, connID, ticket)
	if wire == nil {
		return
	}
	g.serve(ctx, wire, "relay")
}

// holdRelaySpare dials a data socket before any phone needs it and waits for
// the Relay to splice a phone onto it; the handshake clock starts with the
// phone's first message. The Relay pings it while idle, and a silent half-open
// socket times out to release its held flag and data slot.
func (g *Gateway) holdRelaySpare(ctx context.Context, link *relayLink, connID, ticket string, held *atomic.Bool) {
	released := false
	releaseHeld := func() {
		if !released {
			released = true
			held.Store(false)
		}
	}
	defer releaseHeld()

	wire := g.dialRelaySocket(ctx, link, connID, ticket)
	if wire == nil {
		return
	}
	first, err := wire.readWithIdleTimeout(ctx, g.relaySpareIdleTimeout())
	releaseHeld()
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil && g.logger != nil {
			g.logger.Warn("mobile.relay_spare_idle_timeout", "relay", link.url)
		}
		wire.Close(websocket.CloseGoingAway, "")
		return
	}
	g.serve(ctx, &primedWire{wire: wire, first: first}, "relay")
}

func (g *Gateway) dialRelaySocket(ctx context.Context, link *relayLink, connID, ticket string) *wsWire {
	if connID == "" || ticket == "" || strings.ContainsAny(connID, "/?#") {
		return nil
	}
	endpoint, err := relayEndpoint(link.url, "/v1/host/data/"+url.PathEscape(connID)+"?ticket="+url.QueryEscape(ticket))
	if err != nil {
		return nil
	}
	if g.IsAirGapped() {
		g.recordRelayBlocked("data", hostFromURL(endpoint))
		return nil
	}
	conn, err := g.dialRelayEndpoint(ctx, link, endpoint, "data", nil)
	if err != nil {
		g.logger.Warn("mobile.relay_data_dial_failed", "relay", link.url, "error", err)
		return nil
	}
	dataSock := networkactivity.NewSourceSocket(
		g.activityLedger,
		networkactivity.Scope{},
		conn.RemoteAddr(),
		hostFromURL(endpoint),
		networkactivity.SourceRelay,
		"data",
	)
	return newWSWireWithSocket(conn, dataSock)
}

func (g *Gateway) recordRelayBlocked(kind, host string) {
	ledger := g.activityLedger
	if ledger == nil {
		ledger = &networkactivity.Device
	}
	airgap.RecordBlocked(ledger, networkactivity.Scope{}, networkactivity.SourceRelay, kind, host)
}

func hostFromAddr(addr net.Addr) string {
	if addr == nil {
		return ""
	}
	host, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		return addr.String()
	}
	return host
}

func hostFromURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

// maxRelayDataSockets bounds the data sockets one control connection may have
// dialed or open at once, spares included.
const maxRelayDataSockets = 32

// errRelayAddress refuses a Relay that resolves to an address disallowed for
// its policy.
var errRelayAddress = errors.New("relay resolves to a disallowed address")

// relayDialer dials Relay nodes and checks the address actually dialed, after
// DNS, so a node URL cannot aim the computer at cloud metadata or a link-local
// device. When publicOnly is true (nodes added from a phone), loopback,
// private, shared address space, and non-public targets are also refused on
// every dial so DNS rebinding cannot pivot into the computer's network. Proxy
// stays nil so implicit environment proxies cannot bypass DialContext checks.
func relayDialer(publicOnly bool, ledger *networkactivity.Ledger) *websocket.Dialer {
	dialer := &net.Dialer{
		Timeout: handshakeTimeout,
		Control: func(_, address string, _ syscall.RawConn) error {
			return checkRelayDialAddress(address, publicOnly)
		},
	}
	return &websocket.Dialer{
		HandshakeTimeout: handshakeTimeout,
		NetDialContext:   airgap.WrapDialContext(dialer.DialContext, ledger, networkactivity.SourceRelay, "control"),
		Proxy:            nil,
	}
}

func (g *Gateway) dialRelayEndpoint(ctx context.Context, link *relayLink, endpoint, kind string, headers http.Header) (*websocket.Conn, error) {
	var (
		guardedMu sync.Mutex
		guarded   []*airgapGuardedConn
		handedOff bool
	)
	defer func() {
		if handedOff {
			return
		}
		guardedMu.Lock()
		conns := guarded
		guarded = nil
		guardedMu.Unlock()
		for _, c := range conns {
			_ = c.Close()
		}
	}()

	opts := relayDialOptions{
		publicOnly:  link.publicOnly,
		spkiPins:    link.spkiPins,
		endpoint:    endpoint,
		ledger:      g.activityLedger,
		kind:        kind,
		isAirGapped: g.IsAirGapped,
		onAirGapped: g.onAirGapped,
		trackGuardedConn: func(c *airgapGuardedConn) {
			guardedMu.Lock()
			guarded = append(guarded, c)
			guardedMu.Unlock()
		},
	}
	if g.relayDialOpts != nil {
		prevTrack := opts.trackGuardedConn
		opts = g.relayDialOpts(opts)
		if opts.trackGuardedConn == nil {
			opts.trackGuardedConn = prevTrack
		}
	}
	secrets := collectProxySecrets(opts.getenv)
	dialer, err := relayDialerForLinkWithOptions(ctx, opts)
	if err != nil {
		return nil, redactSecretsFromError(err, secrets)
	}
	conn, response, err := dialer.DialContext(ctx, endpoint, headers)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		if g.IsAirGapped() && !errors.Is(err, airgap.ErrBlocked) {
			return nil, airgap.ErrBlocked
		}
		return nil, redactSecretsFromError(err, secrets)
	}
	if g.IsAirGapped() {
		_ = conn.Close()
		g.recordRelayBlocked(kind, hostFromURL(endpoint))
		return nil, airgap.ErrBlocked
	}
	handedOff = true
	return conn, nil
}

func checkRelayDialAddress(address string, publicOnly bool) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	if strings.Contains(host, "%") {
		return errRelayAddress
	}
	addr, parseErr := netip.ParseAddr(host)
	if parseErr != nil || !addr.IsValid() || addr.Zone() != "" {
		return errRelayAddress
	}
	if airgap.Enabled() && !netaddr.IsLoopbackIP(addr) {
		return airgap.ErrBlocked
	}
	if isTUNFakeIPAddr(addr) {
		return fmt.Errorf("%w: %w", errRelayAddress, errRelayTUNFakeIP)
	}
	if netaddr.IsDisallowedMetadataOrSpecial(addr) {
		return errRelayAddress
	}
	if publicOnly && !netaddr.IsPublicIP(addr) {
		return errRelayAddress
	}
	return nil
}

// primedWire hands out a message already read from the wire before reading
// on.
type primedWire struct {
	wire  *wsWire
	first []byte
}

func (p *primedWire) Read(ctx context.Context) ([]byte, error) {
	if first := p.first; first != nil {
		p.first = nil
		return first, nil
	}
	return p.wire.Read(ctx)
}

func (p *primedWire) Write(ctx context.Context, message []byte) error {
	return p.wire.Write(ctx, message)
}

func (p *primedWire) Close(code int, reason string) { p.wire.Close(code, reason) }
