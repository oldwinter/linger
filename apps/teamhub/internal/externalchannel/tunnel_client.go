package externalchannel

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	// hostTokenDomainPrefix matches apps/relay/internal/connectoringress's
	// stateless per-host bearer token derivation prefix.
	hostTokenDomainPrefix = "linger-connector-host/v1:"
	// hostIDDerivationDomain derives a deterministic Relay host identifier from
	// a deployment secret seed when no explicit host ID is configured.
	hostIDDerivationDomain = "linger-connector-host-id/v1:"

	// MaxRelayRoutesPerBatch matches Relay connector-ingress's per-request
	// route registration cap.
	MaxRelayRoutesPerBatch = 64
	// DefaultTunnelPollLimit is the maximum envelopes requested per HTTP poll.
	DefaultTunnelPollLimit = 50
	// DefaultTunnelPollWait is the long-poll wait duration when falling back
	// from WebSocket to HTTP polling.
	DefaultTunnelPollWait = 20 * time.Second
	// DefaultTunnelRouteSyncInterval controls how frequently active bindings
	// are reconciled against Relay connector-ingress.
	DefaultTunnelRouteSyncInterval = 30 * time.Second
	// DefaultTunnelInitialBackoff is the initial reconnect delay after failure.
	DefaultTunnelInitialBackoff = 500 * time.Millisecond
	// DefaultTunnelMaxBackoff caps exponential reconnect backoff.
	DefaultTunnelMaxBackoff = 30 * time.Second
	// DefaultTunnelWSPromoteInterval bounds how long HTTP poll fallback stays
	// active before retrying WebSocket upgrade.
	DefaultTunnelWSPromoteInterval = 2 * time.Minute
	// DefaultTunnelPingInterval keeps outbound WebSocket tunnels alive across
	// NAT gateways and reverse proxies.
	DefaultTunnelPingInterval = 20 * time.Second
	// DefaultTunnelReadTimeout closes half-open WebSocket connections when no
	// frames or control pings arrive.
	DefaultTunnelReadTimeout = 75 * time.Second
	// DefaultTunnelWriteTimeout bounds WebSocket control and ACK frame writes.
	DefaultTunnelWriteTimeout = 10 * time.Second

	// maxTunnelWSMessageBytes accommodates a 1 MiB webhook payload plus JSON
	// envelope framing overhead.
	maxTunnelWSMessageBytes = MaxInboundBodyBytes + (64 << 10)
	// maxTunnelPollResponseBytes caps any single HTTP /poll JSON response body
	// so a misbehaving upstream cannot trigger excessive memory allocation.
	maxTunnelPollResponseBytes = 16 << 20
)

var (
	tunnelHostIDPattern  = regexp.MustCompile(`^[a-zA-Z0-9_-]{4,128}$`)
	tunnelRouteIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{8,128}$`)

	// ErrTunnelSPKIPinMismatch is returned when the Relay leaf certificate's
	// SubjectPublicKeyInfo SHA-256 digest does not match any pinned digest.
	ErrTunnelSPKIPinMismatch = errors.New("externalchannel: relay TLS SPKI pin mismatch")
	// ErrTunnelTLSDowngrade is returned when a TLS handshake completes below TLS 1.2.
	ErrTunnelTLSDowngrade = errors.New("externalchannel: relay TLS version below 1.2")
)

// TunnelRoute describes one active external channel webhook route registered
// with Relay connector-ingress for HMAC verification and tunnel forwarding.
type TunnelRoute struct {
	RouteID       string   `json:"route_id"`
	Provider      Provider `json:"provider"`
	SigningSecret string   `json:"signing_secret"`
}

// TunnelEnvelope is one HMAC-verified external channel webhook delivered by
// Relay connector-ingress over WebSocket or HTTP long-poll.
type TunnelEnvelope struct {
	EnvelopeID string            `json:"envelope_id"`
	HostID     string            `json:"host_id"`
	RouteID    string            `json:"route_id"`
	Provider   Provider          `json:"provider"`
	EventType  string            `json:"event_type"`
	DeliveryID string            `json:"delivery_id,omitempty"`
	ReceivedAt time.Time         `json:"received_at"`
	ExpiresAt  time.Time         `json:"expires_at"`
	Headers    map[string]string `json:"headers,omitempty"`
	Payload    json.RawMessage   `json:"payload"`
}

// TunnelConfig configures a persistent outbound TunnelClient connected to
// Relay connector-ingress.
type TunnelConfig struct {
	// RelayBaseURL is the http(s) origin of the Relay connector-ingress server.
	RelayBaseURL string
	// HostID identifies this local TeamHub host on the Relay
	// (^[a-zA-Z0-9_-]{4,128}$).
	HostID string
	// IngressSecret is the shared secret matching Relay's
	// RELAY_CONNECTOR_INGRESS_SECRET (at least 16 bytes; 32 bytes in production).
	IngressSecret []byte
	// Ingest durably processes one verified Relay envelope (normally
	// Service.IngestInbound). An envelope is ACKed ONLY after Ingest returns nil.
	Ingest func(ctx context.Context, env TunnelEnvelope) (InboundOutcome, error)
	// Routes returns the currently active channel routes to synchronize with
	// Relay (normally Service.ListActiveRelayRoutes). Optional; when nil, route
	// sync is skipped.
	Routes func(ctx context.Context) ([]TunnelRoute, error)
	// Logger receives metadata-only lifecycle logs (never secrets or payloads).
	Logger *slog.Logger
	// ActivityLedger receives blocked_by_airgap events for this tunnel.
	ActivityLedger *networkactivity.Ledger
	// HTTPClient overrides the HTTP client used for /routes, /poll, and /ack.
	HTTPClient *http.Client
	// Dialer overrides the WebSocket dialer used for /ws.
	Dialer *websocket.Dialer
	// PinnedSPKISHA256 optionally pins one or more SHA-256 digests of the
	// Relay leaf certificate's DER SubjectPublicKeyInfo (unpadded base64url,
	// standard base64, or hex, with optional "sha256/" prefix) for private
	// Relays. When non-empty, plain http:// URLs are rejected even on loopback.
	PinnedSPKISHA256 []string
	// PollWait overrides DefaultTunnelPollWait for HTTP poll fallback.
	PollWait time.Duration
	// PollLimit overrides DefaultTunnelPollLimit (1..50).
	PollLimit int
	// RouteSyncInterval overrides DefaultTunnelRouteSyncInterval.
	RouteSyncInterval time.Duration
	// InitialBackoff overrides DefaultTunnelInitialBackoff.
	InitialBackoff time.Duration
	// MaxBackoff overrides DefaultTunnelMaxBackoff.
	MaxBackoff time.Duration
	// WSPromoteInterval overrides DefaultTunnelWSPromoteInterval.
	WSPromoteInterval time.Duration
	// PingInterval overrides DefaultTunnelPingInterval.
	PingInterval time.Duration
	// ReadTimeout overrides DefaultTunnelReadTimeout.
	ReadTimeout time.Duration
	// WriteTimeout overrides DefaultTunnelWriteTimeout.
	WriteTimeout time.Duration
}

// DeriveHostToken derives the stateless per-host bearer token accepted by
// Relay connector-ingress using the same HMAC-SHA256 construction as
// apps/relay/internal/connectoringress.DeriveHostToken.
func DeriveHostToken(ingressKey []byte, hostID string) string {
	mac := hmac.New(sha256.New, ingressKey)
	mac.Write([]byte(hostTokenDomainPrefix))
	mac.Write([]byte(hostID))
	return hex.EncodeToString(mac.Sum(nil))
}

// DeriveDeterministicHostID derives a stable Relay host identifier from a
// deployment key when no explicit TEAMHUB_CONNECTOR_RELAY_HOST_ID is set.
func DeriveDeterministicHostID(seed []byte) string {
	mac := hmac.New(sha256.New, seed)
	mac.Write([]byte(hostIDDerivationDomain))
	return "thost_" + hex.EncodeToString(mac.Sum(nil))[:24]
}

// TunnelClient maintains a persistent, cancelable outbound connection from
// local TeamHub to a Relay connector-ingress server. It prefers WebSocket push
// (/v1/connectors/hosts/{hostId}/ws), automatically falls back to HTTP
// long-poll (/poll) when WebSocket upgrades fail, syncs active channel routes
// (/routes), dispatches received envelopes into IngestInbound, and issues
// two-phase ACKs (/ack) only after durable ingestion succeeds.
type TunnelClient struct {
	relayHTTPBase     string
	relayWSURL        string
	hostID            string
	hostToken         string
	ingest            func(ctx context.Context, env TunnelEnvelope) (InboundOutcome, error)
	routes            func(ctx context.Context) ([]TunnelRoute, error)
	logger            *slog.Logger
	httpClient        *http.Client
	dialer            *websocket.Dialer
	pollWait          time.Duration
	pollLimit         int
	routeSyncInterval time.Duration
	initialBackoff    time.Duration
	maxBackoff        time.Duration
	wsPromoteInterval time.Duration
	pingInterval      time.Duration
	readTimeout       time.Duration
	writeTimeout      time.Duration

	routeSyncCh chan struct{}

	disabled     atomic.Bool
	activeMu     sync.Mutex
	activeCancel context.CancelFunc

	syncMu     sync.Mutex
	routesMu   sync.Mutex
	synced     map[string]TunnelRoute
	syncedOnce bool
}

// NewTunnelClient validates cfg and builds a TunnelClient ready for Run.
func NewTunnelClient(cfg TunnelConfig) (*TunnelClient, error) {
	baseURL := strings.TrimSpace(cfg.RelayBaseURL)
	if baseURL == "" || strings.ContainsAny(baseURL, " \t\r\n") {
		return nil, fmt.Errorf("invalid connector relay URL %q", cfg.RelayBaseURL)
	}
	parsed, err := url.Parse(baseURL)
	if err != nil {
		return nil, fmt.Errorf("invalid connector relay URL %q", cfg.RelayBaseURL)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if parsed.Hostname() == "" || (scheme != "http" && scheme != "https") ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
		hasUnsafeURLPath(parsed.Path) {
		return nil, fmt.Errorf("invalid connector relay URL %q", cfg.RelayBaseURL)
	}
	if scheme == "http" && !isLoopbackHost(parsed.Hostname()) {
		return nil, fmt.Errorf("connector relay URL %q must use https for non-loopback hosts", cfg.RelayBaseURL)
	}
	parsedPins, err := parseTunnelSPKIPins(cfg.PinnedSPKISHA256)
	if err != nil {
		return nil, fmt.Errorf("invalid connector relay SPKI pin: %w", err)
	}
	if len(parsedPins) > 0 && scheme != "https" {
		return nil, fmt.Errorf("connector relay URL %q must use https when PinnedSPKISHA256 is set", cfg.RelayBaseURL)
	}
	parsed.Scheme = scheme
	baseURL = strings.TrimRight(parsed.String(), "/")

	hostID := strings.TrimSpace(cfg.HostID)
	if !tunnelHostIDPattern.MatchString(hostID) {
		return nil, fmt.Errorf("invalid connector relay host ID %q", cfg.HostID)
	}
	if len(cfg.IngressSecret) < 16 {
		return nil, errors.New("connector relay ingress secret must be at least 16 bytes")
	}
	if cfg.Ingest == nil {
		return nil, errors.New("connector tunnel ingest handler is required")
	}

	wsParsed := *parsed
	if wsParsed.Scheme == "https" {
		wsParsed.Scheme = "wss"
	} else {
		wsParsed.Scheme = "ws"
	}
	wsParsed.Path = strings.TrimRight(wsParsed.Path, "/") + "/v1/connectors/hosts/" + url.PathEscape(hostID) + "/ws"

	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	pollWait := cfg.PollWait
	if pollWait <= 0 {
		pollWait = DefaultTunnelPollWait
	}
	pollLimit := cfg.PollLimit
	if pollLimit <= 0 || pollLimit > DefaultTunnelPollLimit {
		pollLimit = DefaultTunnelPollLimit
	}
	routeSyncInterval := cfg.RouteSyncInterval
	if routeSyncInterval <= 0 {
		routeSyncInterval = DefaultTunnelRouteSyncInterval
	}
	initialBackoff := cfg.InitialBackoff
	if initialBackoff <= 0 {
		initialBackoff = DefaultTunnelInitialBackoff
	}
	maxBackoff := cfg.MaxBackoff
	if maxBackoff <= 0 {
		maxBackoff = DefaultTunnelMaxBackoff
	}
	if maxBackoff < initialBackoff {
		maxBackoff = initialBackoff
	}
	wsPromoteInterval := cfg.WSPromoteInterval
	if wsPromoteInterval <= 0 {
		wsPromoteInterval = DefaultTunnelWSPromoteInterval
	}
	pingInterval := cfg.PingInterval
	if pingInterval <= 0 {
		pingInterval = DefaultTunnelPingInterval
	}
	readTimeout := cfg.ReadTimeout
	if readTimeout <= 0 {
		readTimeout = DefaultTunnelReadTimeout
	}
	writeTimeout := cfg.WriteTimeout
	if writeTimeout <= 0 {
		writeTimeout = DefaultTunnelWriteTimeout
	}

	tlsCfg := buildTunnelTLSConfig(parsedPins)
	noRedirect := func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	var httpClient *http.Client
	if cfg.HTTPClient == nil {
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.TLSClientConfig = tlsCfg.Clone()
		airgap.GuardTransportInPlace(tr, cfg.ActivityLedger, "channel", "sync")
		httpClient = &http.Client{
			Transport: tr,
			Timeout:   max(pollWait+10*time.Second, 15*time.Second),
			// Refuse HTTP 3xx redirects so Authorization bearer tokens and
			// decrypted webhook signing secrets can never be forwarded to an
			// unintended origin.
			CheckRedirect: noRedirect,
		}
	} else {
		cloned := *cfg.HTTPClient
		if cloned.CheckRedirect == nil {
			cloned.CheckRedirect = noRedirect
		}
		if cloned.Transport == nil {
			tr := http.DefaultTransport.(*http.Transport).Clone()
			tr.TLSClientConfig = tlsCfg.Clone()
			airgap.GuardTransportInPlace(tr, cfg.ActivityLedger, "channel", "sync")
			cloned.Transport = tr
		} else if tr, ok := cloned.Transport.(*http.Transport); ok && tr != nil {
			trCopy := tr.Clone()
			trCopy.TLSClientConfig = mergeTunnelTLSConfig(trCopy.TLSClientConfig, parsedPins)
			airgap.GuardTransportInPlace(trCopy, cfg.ActivityLedger, "channel", "sync")
			cloned.Transport = trCopy
		} else {
			cloned.Transport = airgap.WrapTransport(cloned.Transport, cfg.ActivityLedger, "channel", "sync")
		}
		httpClient = &cloned
	}
	var dialer *websocket.Dialer
	if cfg.Dialer == nil {
		d := *websocket.DefaultDialer
		d.HandshakeTimeout = 10 * time.Second
		d.TLSClientConfig = tlsCfg.Clone()
		d.Proxy = nil
		d.NetDialContext = airgap.WrapDialContext(d.NetDialContext, cfg.ActivityLedger, "channel", "sync")
		dialer = &d
	} else {
		d := *cfg.Dialer
		d.TLSClientConfig = mergeTunnelTLSConfig(d.TLSClientConfig, parsedPins)
		d.Proxy = nil
		d.NetDialContext = airgap.WrapDialContext(d.NetDialContext, cfg.ActivityLedger, "channel", "sync")
		dialer = &d
	}

	secretCopy := append([]byte(nil), cfg.IngressSecret...)
	return &TunnelClient{
		relayHTTPBase:     baseURL,
		relayWSURL:        wsParsed.String(),
		hostID:            hostID,
		hostToken:         DeriveHostToken(secretCopy, hostID),
		ingest:            cfg.Ingest,
		routes:            cfg.Routes,
		logger:            logger,
		httpClient:        httpClient,
		dialer:            dialer,
		pollWait:          pollWait,
		pollLimit:         pollLimit,
		routeSyncInterval: routeSyncInterval,
		initialBackoff:    initialBackoff,
		maxBackoff:        maxBackoff,
		wsPromoteInterval: wsPromoteInterval,
		pingInterval:      pingInterval,
		readTimeout:       readTimeout,
		writeTimeout:      writeTimeout,
		routeSyncCh:       make(chan struct{}, 1),
		synced:            make(map[string]TunnelRoute),
	}, nil
}

// HostID returns the Relay host identifier authenticated by this TunnelClient.
func (c *TunnelClient) HostID() string {
	return c.hostID
}

// TriggerRouteSync schedules an immediate, coalesced synchronization of active
// channel routes with Relay connector-ingress. Safe to call concurrently.
func (c *TunnelClient) TriggerRouteSync() {
	if c == nil {
		return
	}
	select {
	case c.routeSyncCh <- struct{}{}:
	default:
	}
}

// Run maintains the outbound Relay connector tunnel until ctx is canceled.
// It uses exponential backoff with jitter across reconnects, automatically
// falls back to HTTP long-poll when WebSocket upgrades are rejected, and
// guarantees all child goroutines exit before returning.
func (c *TunnelClient) Run(ctx context.Context) {
	if c == nil {
		return
	}
	backoff := c.initialBackoff
	var preferPollUntil time.Time

	for {
		if ctx.Err() != nil {
			return
		}

		if c.disabled.Load() {
			if !sleepWithJitter(ctx, c.initialBackoff) {
				return
			}
			continue
		}

		if time.Now().Before(preferPollUntil) {
			pollErr := c.runPollSession(ctx, preferPollUntil)
			if ctx.Err() != nil {
				return
			}
			if pollErr == nil {
				// Fallback window elapsed cleanly; try upgrading back to WebSocket.
				preferPollUntil = time.Time{}
				backoff = c.initialBackoff
				continue
			}
			c.logger.Warn("externalchannel.tunnel.poll_failed",
				"host_id", c.hostID,
				"retry_in_ms", backoff.Milliseconds(),
				"error", pollErr,
			)
			if !sleepWithJitter(ctx, backoff) {
				return
			}
			backoff = min(backoff*2, c.maxBackoff)
			continue
		}

		if err := c.syncRoutes(ctx, true); err != nil {
			if ctx.Err() != nil {
				return
			}
			c.logger.Warn("externalchannel.tunnel.route_sync_failed",
				"host_id", c.hostID,
				"retry_in_ms", backoff.Milliseconds(),
				"error", err,
			)
			if !sleepWithJitter(ctx, backoff) {
				return
			}
			backoff = min(backoff*2, c.maxBackoff)
			continue
		}

		headers := http.Header{
			"Authorization": []string{"Bearer " + c.hostToken},
		}
		conn, resp, dialErr := c.dialer.DialContext(ctx, c.relayWSURL, headers)
		statusCode := 0
		if resp != nil {
			statusCode = resp.StatusCode
			if resp.Body != nil {
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
				_ = resp.Body.Close()
			}
		}
		if dialErr != nil {
			if ctx.Err() != nil {
				return
			}
			if isWSUpgradeFallbackError(dialErr, statusCode) {
				c.logger.Info("externalchannel.tunnel.ws_upgrade_fallback",
					"host_id", c.hostID,
					"status", statusCode,
				)
				backoff = c.initialBackoff
				preferPollUntil = time.Now().Add(c.wsPromoteInterval)
				continue
			}
			c.logger.Warn("externalchannel.tunnel.ws_dial_failed",
				"host_id", c.hostID,
				"status", statusCode,
				"retry_in_ms", backoff.Milliseconds(),
				"error", dialErr,
			)
			if !sleepWithJitter(ctx, backoff) {
				return
			}
			backoff = min(backoff*2, c.maxBackoff)
			continue
		}

		connectedAt := time.Now()
		c.logger.Info("externalchannel.tunnel.ws_connected", "host_id", c.hostID)
		processed, wsErr := c.runWSSession(ctx, conn)
		if ctx.Err() != nil {
			return
		}
		if processed > 0 || time.Since(connectedAt) >= 5*time.Second {
			backoff = c.initialBackoff
		}
		c.logger.Warn("externalchannel.tunnel.ws_disconnected",
			"host_id", c.hostID,
			"processed", processed,
			"retry_in_ms", backoff.Milliseconds(),
			"error", wsErr,
		)
		if !sleepWithJitter(ctx, backoff) {
			return
		}
		backoff = min(backoff*2, c.maxBackoff)
	}
}

// SetDisabled pauses the tunnel when the external-connectors Core Module is
// disabled, closing any active WebSocket session immediately.
func (c *TunnelClient) SetDisabled(disabled bool) {
	if c == nil {
		return
	}
	c.disabled.Store(disabled)
	if disabled {
		c.activeMu.Lock()
		cancel := c.activeCancel
		c.activeMu.Unlock()
		if cancel != nil {
			cancel()
		}
	}
}

func (c *TunnelClient) runWSSession(ctx context.Context, conn *websocket.Conn) (int, error) {
	sessionCtx, cancelSession := context.WithCancel(ctx)
	c.activeMu.Lock()
	c.activeCancel = cancelSession
	c.activeMu.Unlock()
	unsubAirgap := airgap.OnChange(func(enabled bool) {
		if enabled {
			cancelSession()
		}
	})
	if airgap.Enabled() || c.disabled.Load() {
		cancelSession()
	}
	var writeMu sync.Mutex
	var wg sync.WaitGroup

	afterDone := make(chan struct{})
	stopCloser := context.AfterFunc(sessionCtx, func() {
		defer close(afterDone)
		writeMu.Lock()
		_ = conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseGoingAway, "client closing"),
			time.Now().Add(time.Second),
		)
		_ = conn.Close()
		writeMu.Unlock()
	})
	defer func() {
		unsubAirgap()
		c.activeMu.Lock()
		c.activeCancel = nil
		c.activeMu.Unlock()
		cancelSession()
		if !stopCloser() {
			<-afterDone
		}
		wg.Wait()
		writeMu.Lock()
		_ = conn.Close()
		writeMu.Unlock()
	}()

	conn.SetReadLimit(maxTunnelWSMessageBytes)
	_ = conn.SetReadDeadline(time.Now().Add(c.readTimeout))
	conn.SetPingHandler(func(appData string) error {
		_ = conn.SetReadDeadline(time.Now().Add(c.readTimeout))
		writeMu.Lock()
		defer writeMu.Unlock()
		return conn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(c.writeTimeout))
	})
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(c.readTimeout))
	})

	writeJSON := func(v any) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		if err := conn.SetWriteDeadline(time.Now().Add(c.writeTimeout)); err != nil {
			return err
		}
		return conn.WriteJSON(v)
	}
	writePing := func() error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(c.writeTimeout))
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		pingTicker := time.NewTicker(c.pingInterval)
		defer pingTicker.Stop()
		for {
			select {
			case <-sessionCtx.Done():
				return
			case <-pingTicker.C:
				if err := writePing(); err != nil {
					cancelSession()
					return
				}
			}
		}
	}()

	if c.routes != nil {
		// Run periodic and triggered route reconciliation on a dedicated
		// cancelable goroutine so slow multi-batch HTTP route syncs never
		// delay WebSocket keepalive pings.
		wg.Add(1)
		go func() {
			defer wg.Done()
			syncTicker := time.NewTicker(c.routeSyncInterval)
			defer syncTicker.Stop()
			runSync := func() {
				if sessionCtx.Err() != nil {
					return
				}
				if err := c.syncRoutes(sessionCtx, false); err != nil && sessionCtx.Err() == nil {
					c.logger.Warn("externalchannel.tunnel.route_sync_failed",
						"host_id", c.hostID,
						"error", err,
					)
				}
			}
			for {
				select {
				case <-sessionCtx.Done():
					return
				case <-syncTicker.C:
					runSync()
				case <-c.routeSyncCh:
					runSync()
				}
			}
		}()
	}

	processed := 0
	for {
		msgType, data, readErr := conn.ReadMessage()
		if readErr != nil {
			return processed, readErr
		}
		_ = conn.SetReadDeadline(time.Now().Add(c.readTimeout))
		if msgType != websocket.TextMessage {
			continue
		}

		var frame struct {
			Type     string         `json:"type"`
			Envelope TunnelEnvelope `json:"envelope"`
			Message  string         `json:"message"`
		}
		if err := json.Unmarshal(data, &frame); err != nil {
			continue
		}
		switch frame.Type {
		case "envelope":
			env := frame.Envelope
			if !c.shouldProcessEnvelope(env) {
				continue
			}
			// Two-phase ACK: durably ingest BEFORE acknowledging the envelope.
			if _, ingestErr := c.ingest(sessionCtx, env); ingestErr != nil {
				if sessionCtx.Err() != nil {
					return processed, sessionCtx.Err()
				}
				c.logger.Warn("externalchannel.tunnel.ingest_failed",
					"host_id", c.hostID,
					"envelope_id", env.EnvelopeID,
					"route_id", env.RouteID,
					"provider", string(env.Provider),
					"error", ingestErr,
				)
				// Intentionally skip ACK so Relay redelivers after lease expiry.
				continue
			}
			processed++
			ackFrame := map[string]any{
				"type":         "ack",
				"envelope_ids": []string{env.EnvelopeID},
			}
			if ackErr := writeJSON(ackFrame); ackErr != nil {
				// Best-effort HTTP ACK fallback because ingestion already committed.
				if ctx.Err() == nil {
					ackCtx, ackCancel := context.WithTimeout(ctx, 5*time.Second)
					_ = c.ackHTTP(ackCtx, []string{env.EnvelopeID})
					ackCancel()
				}
				return processed, fmt.Errorf("write ws ack: %w", ackErr)
			}
		case "error":
			c.logger.Warn("externalchannel.tunnel.relay_error",
				"host_id", c.hostID,
				"message", frame.Message,
			)
		case "pong", "routes_registered":
		}
	}
}

func (c *TunnelClient) runPollSession(ctx context.Context, until time.Time) error {
	if err := c.syncRoutes(ctx, true); err != nil {
		return err
	}
	lastSync := time.Now()
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		remaining := time.Until(until)
		if remaining <= 0 {
			return nil
		}

		needSync := time.Since(lastSync) >= c.routeSyncInterval
		select {
		case <-c.routeSyncCh:
			needSync = true
		default:
		}
		if needSync {
			if err := c.syncRoutes(ctx, false); err != nil {
				return err
			}
			lastSync = time.Now()
		}

		wait := min(c.pollWait, remaining)
		pollStart := time.Now()
		envelopes, err := c.pollHTTP(ctx, wait)
		if err != nil {
			return err
		}
		if len(envelopes) == 0 {
			// Guard against a tight CPU/network spin loop if an upstream proxy
			// returns immediate empty 200 responses without honoring wait_ms.
			minExpected := min(wait/2, 25*time.Millisecond)
			if minExpected > 0 && time.Since(pollStart) < minExpected {
				if !sleepWithJitter(ctx, min(c.initialBackoff, remaining)) {
					return ctx.Err()
				}
			}
			continue
		}

		ackedIDs := make([]string, 0, len(envelopes))
		for _, env := range envelopes {
			if ctx.Err() != nil {
				break
			}
			if !c.shouldProcessEnvelope(env) {
				continue
			}
			// Two-phase ACK: durably ingest BEFORE acknowledging the envelope.
			if _, ingestErr := c.ingest(ctx, env); ingestErr != nil {
				if ctx.Err() != nil {
					break
				}
				c.logger.Warn("externalchannel.tunnel.ingest_failed",
					"host_id", c.hostID,
					"envelope_id", env.EnvelopeID,
					"route_id", env.RouteID,
					"provider", string(env.Provider),
					"error", ingestErr,
				)
				continue
			}
			ackedIDs = append(ackedIDs, env.EnvelopeID)
		}
		if len(ackedIDs) > 0 && ctx.Err() == nil {
			if err := c.ackHTTP(ctx, ackedIDs); err != nil {
				return err
			}
		}
	}
}

// shouldProcessEnvelope enforces host binding, payload bounds, and expiry
// before an envelope from Relay WS or HTTP poll enters local ingestion.
func (c *TunnelClient) shouldProcessEnvelope(env TunnelEnvelope) bool {
	if strings.TrimSpace(env.EnvelopeID) == "" || len(env.Payload) > MaxInboundBodyBytes {
		return false
	}
	if host := strings.TrimSpace(env.HostID); host != "" && host != c.hostID {
		c.logger.Warn("externalchannel.tunnel.envelope_host_mismatch",
			"expected_host_id", c.hostID,
			"envelope_host_id", host,
			"envelope_id", env.EnvelopeID,
		)
		return false
	}
	if !env.ExpiresAt.IsZero() && time.Now().After(env.ExpiresAt) {
		c.logger.Warn("externalchannel.tunnel.envelope_expired",
			"host_id", c.hostID,
			"envelope_id", env.EnvelopeID,
			"expires_at", env.ExpiresAt.UTC().Format(time.RFC3339),
		)
		return false
	}
	return true
}

// syncRoutes reconciles active local channel routes with Relay connector-ingress.
// When forceAll is true (such as on initial connect or reconnect), every active
// route is re-registered so Relay restarts never lose route state.
func (c *TunnelClient) syncRoutes(ctx context.Context, forceAll bool) error {
	if c.routes == nil {
		return nil
	}
	c.syncMu.Lock()
	defer c.syncMu.Unlock()
	loaded, err := c.routes(ctx)
	if err != nil {
		return fmt.Errorf("load active external channel routes: %w", err)
	}

	desired := make(map[string]TunnelRoute, len(loaded))
	for _, rt := range loaded {
		routeID := strings.TrimSpace(rt.RouteID)
		secret := strings.TrimSpace(rt.SigningSecret)
		provider, pErr := ParseProvider(string(rt.Provider))
		if pErr != nil || !tunnelRouteIDPattern.MatchString(routeID) || len(secret) < 8 || len(secret) > 512 {
			continue
		}
		desired[routeID] = TunnelRoute{
			RouteID:       routeID,
			Provider:      provider,
			SigningSecret: secret,
		}
	}

	c.routesMu.Lock()
	prev := make(map[string]TunnelRoute, len(c.synced))
	for k, v := range c.synced {
		prev[k] = v
	}
	hadSynced := c.syncedOnce
	c.routesMu.Unlock()

	var toRegister []TunnelRoute
	for id, rt := range desired {
		old, exists := prev[id]
		if forceAll || !hadSynced || !exists || old != rt {
			toRegister = append(toRegister, rt)
		}
	}
	var toDelete []string
	for id := range prev {
		if _, exists := desired[id]; !exists {
			toDelete = append(toDelete, id)
		}
	}

	// Register routes in bounded batches (Relay caps each POST at 64 routes).
	for start := 0; start < len(toRegister); start += MaxRelayRoutesPerBatch {
		end := min(start+MaxRelayRoutesPerBatch, len(toRegister))
		if err := c.registerRoutesHTTP(ctx, toRegister[start:end]); err != nil {
			return err
		}
	}
	for _, routeID := range toDelete {
		if err := c.deleteRouteHTTP(ctx, routeID); err != nil {
			return err
		}
	}

	c.routesMu.Lock()
	c.synced = desired
	c.syncedOnce = true
	c.routesMu.Unlock()

	if len(toRegister) > 0 || len(toDelete) > 0 {
		c.logger.Info("externalchannel.tunnel.routes_synced",
			"host_id", c.hostID,
			"registered", len(toRegister),
			"deleted", len(toDelete),
			"active", len(desired),
		)
	}
	return nil
}

func (c *TunnelClient) registerRoutesHTTP(ctx context.Context, routes []TunnelRoute) error {
	if len(routes) == 0 {
		return nil
	}
	payload, err := json.Marshal(map[string]any{"routes": routes})
	if err != nil {
		return err
	}
	endpoint := c.relayHTTPBase + "/v1/connectors/hosts/" + url.PathEscape(c.hostID) + "/routes"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.hostToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("register connector routes: relay returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func (c *TunnelClient) deleteRouteHTTP(ctx context.Context, routeID string) error {
	endpoint := c.relayHTTPBase + "/v1/connectors/hosts/" + url.PathEscape(c.hostID) + "/routes/" + url.PathEscape(routeID)
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.hostToken)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode == http.StatusNotFound || (resp.StatusCode >= 200 && resp.StatusCode < 300) {
		return nil
	}
	return fmt.Errorf("delete connector route %s: relay returned HTTP %d", routeID, resp.StatusCode)
}

func (c *TunnelClient) pollHTTP(ctx context.Context, wait time.Duration) ([]TunnelEnvelope, error) {
	waitMs := max(wait.Milliseconds(), 0)
	endpoint := fmt.Sprintf("%s/v1/connectors/hosts/%s/poll?limit=%d&wait_ms=%s",
		c.relayHTTPBase,
		url.PathEscape(c.hostID),
		c.pollLimit,
		strconv.FormatInt(waitMs, 10),
	)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.hostToken)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("poll connector envelopes: relay returned HTTP %d", resp.StatusCode)
	}

	maxRespBytes := min(int64(c.pollLimit)*maxTunnelWSMessageBytes+(64<<10), maxTunnelPollResponseBytes)
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxRespBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read connector poll response: %w", err)
	}
	if int64(len(body)) > maxRespBytes {
		return nil, fmt.Errorf("poll connector envelopes: response exceeds %d byte limit", maxRespBytes)
	}
	var out struct {
		Envelopes []TunnelEnvelope `json:"envelopes"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, fmt.Errorf("decode connector poll response: %w", err)
	}
	if len(out.Envelopes) > c.pollLimit {
		return nil, fmt.Errorf("poll connector envelopes: relay returned %d envelopes exceeding limit %d", len(out.Envelopes), c.pollLimit)
	}
	for _, env := range out.Envelopes {
		if len(env.Payload) > MaxInboundBodyBytes {
			return nil, fmt.Errorf("poll connector envelopes: envelope %q payload exceeds %d bytes", env.EnvelopeID, MaxInboundBodyBytes)
		}
	}
	return out.Envelopes, nil
}

func hasUnsafeURLPath(rawPath string) bool {
	if strings.Contains(rawPath, `\`) {
		return true
	}
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func isLoopbackHost(host string) bool {
	host = strings.TrimSpace(host)
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func stripTunnelSPKIPinPrefix(trimmed string) string {
	if rest, ok := strings.CutPrefix(trimmed, "sha256//"); ok {
		// Standard base64 of a 32-byte digest with digest[0] >= 0xfc starts with '/'
		// and is 44 chars ending with '='. Under the single-slash "sha256/" prefix
		// it appears as "sha256//" followed by 43 chars ending with '='; preserve '/'.
		if len(rest) == 43 && strings.HasSuffix(rest, "=") {
			return "/" + rest
		}
		return rest
	}
	if rest, ok := strings.CutPrefix(trimmed, "sha256/"); ok {
		return rest
	}
	if rest, ok := strings.CutPrefix(trimmed, "sha256:"); ok {
		return rest
	}
	return trimmed
}

func parseTunnelSPKIPins(rawPins []string) ([][]byte, error) {
	if len(rawPins) == 0 {
		return nil, nil
	}
	parsed := make([][]byte, 0, len(rawPins))
	for _, raw := range rawPins {
		trimmed := stripTunnelSPKIPinPrefix(strings.TrimSpace(raw))
		if trimmed == "" {
			return nil, errors.New("SPKI pin must not be empty")
		}
		var digest []byte
		var err error
		switch len(trimmed) {
		case 43:
			digest, err = base64.RawURLEncoding.DecodeString(trimmed)
		case 44:
			digest, err = base64.StdEncoding.DecodeString(trimmed)
		case 64:
			digest, err = hex.DecodeString(trimmed)
		default:
			return nil, fmt.Errorf("invalid SPKI SHA-256 pin length %d", len(trimmed))
		}
		if err != nil || len(digest) != sha256.Size {
			return nil, errors.New("invalid SPKI SHA-256 pin encoding")
		}
		parsed = append(parsed, digest)
	}
	return parsed, nil
}

func verifyTunnelSPKIPins(parsedPins [][]byte) func(tls.ConnectionState) error {
	return func(cs tls.ConnectionState) error {
		if cs.Version < tls.VersionTLS12 {
			return fmt.Errorf("%w: negotiated 0x%04x", ErrTunnelTLSDowngrade, cs.Version)
		}
		if len(cs.PeerCertificates) == 0 {
			return fmt.Errorf("%w: peer presented no certificate", ErrTunnelSPKIPinMismatch)
		}
		sum := sha256.Sum256(cs.PeerCertificates[0].RawSubjectPublicKeyInfo)
		matched := 0
		for _, pin := range parsedPins {
			matched |= subtle.ConstantTimeCompare(sum[:], pin)
		}
		if matched != 1 {
			got := base64.RawURLEncoding.EncodeToString(sum[:])
			return fmt.Errorf("%w: leaf SPKI %s did not match any configured pin", ErrTunnelSPKIPinMismatch, got)
		}
		return nil
	}
}

func buildTunnelTLSConfig(parsedPins [][]byte) *tls.Config {
	cfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
	}
	if len(parsedPins) > 0 {
		// InsecureSkipVerify disables default CA chain validation so private
		// Relays with self-signed or IP-SAN certificates can authenticate
		// directly against constant-time leaf SPKI pins on fresh and resumed
		// TLS sessions.
		cfg.InsecureSkipVerify = true
		cfg.VerifyConnection = verifyTunnelSPKIPins(parsedPins)
	}
	return cfg
}

func mergeTunnelTLSConfig(existing *tls.Config, parsedPins [][]byte) *tls.Config {
	var cfg *tls.Config
	if existing != nil {
		cfg = existing.Clone()
	} else {
		cfg = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	if cfg.MinVersion < tls.VersionTLS12 {
		cfg.MinVersion = tls.VersionTLS12
	}
	if len(parsedPins) > 0 {
		pinCheck := verifyTunnelSPKIPins(parsedPins)
		prevVerify := cfg.VerifyConnection
		if cfg.RootCAs == nil {
			cfg.InsecureSkipVerify = true
		}
		cfg.VerifyConnection = func(cs tls.ConnectionState) error {
			if prevVerify != nil {
				if err := prevVerify(cs); err != nil {
					return err
				}
			}
			return pinCheck(cs)
		}
	}
	return cfg
}

func (c *TunnelClient) ackHTTP(ctx context.Context, envelopeIDs []string) error {
	if len(envelopeIDs) == 0 {
		return nil
	}
	payload, err := json.Marshal(map[string]any{"envelope_ids": envelopeIDs})
	if err != nil {
		return err
	}
	endpoint := c.relayHTTPBase + "/v1/connectors/hosts/" + url.PathEscape(c.hostID) + "/ack"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.hostToken)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("ack connector envelopes: relay returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// isWSUpgradeFallbackError reports whether a WebSocket dial failure indicates
// that WebSocket upgrades are blocked or unsupported (so HTTP /poll fallback
// should take over) rather than an auth failure or unreachable host.
func isWSUpgradeFallbackError(err error, statusCode int) bool {
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusTooManyRequests {
		return false
	}
	if errors.Is(err, websocket.ErrBadHandshake) {
		return true
	}
	return statusCode == http.StatusBadRequest ||
		statusCode == http.StatusForbidden ||
		statusCode == http.StatusNotFound ||
		statusCode == http.StatusMethodNotAllowed ||
		statusCode == http.StatusUpgradeRequired ||
		statusCode == http.StatusNotImplemented ||
		statusCode == http.StatusBadGateway
}

// sleepWithJitter sleeps for a jittered duration in [base/2, base] or exits
// early when ctx is canceled. Uses crypto/rand to avoid weak PRNG lint issues.
func sleepWithJitter(ctx context.Context, base time.Duration) bool {
	if base <= 0 {
		return ctx.Err() == nil
	}
	half := base / 2
	delay := base
	if half > 0 {
		var buf [8]byte
		if _, err := rand.Read(buf[:]); err == nil {
			jitter := time.Duration(binary.LittleEndian.Uint64(buf[:]) % uint64(half+1))
			delay = half + jitter
		}
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
