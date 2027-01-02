package mobilegateway

import (
	"context"
	"errors"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	// relayMaxMessage and relayMaxControlBytes match the Relay's per-message limits.
	relayMaxMessage      = 70000
	relayMaxControlBytes = 4096

	// tcpNotSentLowatBytes caps unsent bytes queued in the kernel TCP send buffer
	// on Darwin and Linux so control and interactive frames never sit behind
	// megabytes of buffered bulk download data, and backpressure surfaces early.
	tcpNotSentLowatBytes = 128 * 1024
)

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

	idleMu      sync.Mutex
	idleTimeout time.Duration
	idleCap     time.Time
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
		_ = configureTCPSendBuffer(tcp)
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
		w.idleMu.Lock()
		if w.idleTimeout > 0 {
			d := deadline(w.idleTimeout)
			if !w.idleCap.IsZero() && w.idleCap.Before(d) {
				d = w.idleCap
			}
			_ = conn.SetReadDeadline(d)
		}
		w.idleMu.Unlock()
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
	return w.readWithIdle(ctx, 0)
}

// ReadIdle waits for the next binary message while enforcing an idle read
// timeout refreshed on each incoming WebSocket Ping. Used for idle Relay spare
// sockets so NAT drops cannot leave them stuck indefinitely.
func (w *wsWire) ReadIdle(ctx context.Context, timeout time.Duration) ([]byte, error) {
	return w.readWithIdle(ctx, timeout)
}

func (w *wsWire) readWithIdle(ctx context.Context, idle time.Duration) ([]byte, error) {
	if err := w.pongError(); err != nil {
		return nil, err
	}
	capDeadline, hasCap := ctx.Deadline()
	if idle > 0 {
		w.idleMu.Lock()
		w.idleTimeout = idle
		if hasCap {
			w.idleCap = capDeadline
		} else {
			w.idleCap = time.Time{}
		}
		d := deadline(idle)
		if hasCap && capDeadline.Before(d) {
			d = capDeadline
		}
		_ = w.conn.SetReadDeadline(d)
		w.idleMu.Unlock()
		defer func() {
			w.idleMu.Lock()
			w.idleTimeout = 0
			w.idleCap = time.Time{}
			w.idleMu.Unlock()
		}()
	} else if hasCap {
		_ = w.conn.SetReadDeadline(capDeadline)
	} else {
		_ = w.conn.SetReadDeadline(time.Time{})
	}
	if ctx.Err() != nil {
		return nil, context.Cause(ctx)
	}
	afterDone := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		defer close(afterDone)
		if idle > 0 {
			w.idleMu.Lock()
			w.idleTimeout = 0
			w.idleCap = time.Time{}
			w.idleMu.Unlock()
		}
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

// primedWire hands out a message already read from the wire before reading on.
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
		// Browser-originated sessions may still use the existing Web client.
		// Never let a socket head erase the actual HTTP upgrade's Origin.
		parent := context.WithValue(serveCtx, tunnelOriginKey{}, len(r.Header.Values("Origin")) > 0)
		g.serve(parent, g.wrapSessionWire(newWSWireWithSocket(conn, sock), nil), "lan")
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

type namedInterfaceAddr struct {
	ifaceName string
	addr      net.Addr
}

func directURLsFromAddrs(addrs []net.Addr, port int) []string {
	named := make([]namedInterfaceAddr, 0, len(addrs))
	for _, addr := range addrs {
		named = append(named, namedInterfaceAddr{addr: addr})
	}
	return directURLsFromNamedAddrs(named, port)
}

func directURLsFromNamedAddrs(addrs []namedInterfaceAddr, port int) []string {
	return directURLsFromNamedAddrsLingerx(addrs, port)
}

// classifyDirectAddresses splits ws://host:port direct endpoints into private
// LAN (RFC 1918) and shared overlay (RFC 6598 100.64.0.0/10, such as Tailscale)
// IPv4 host addresses, preserving order and deduplicating hosts.
func classifyDirectAddresses(endpoints []string) ([]string, []string) {
	return classifyDirectEndpointURLsLingerx(endpoints)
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
