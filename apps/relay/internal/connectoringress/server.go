package connectoringress

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	// MaxIngressBodyBytes caps external webhook callback request bodies (1 MiB).
	MaxIngressBodyBytes = 1 << 20
	// MaxControlBodyBytes caps host route-registration and ACK JSON payloads.
	MaxControlBodyBytes = 64 << 10
	// MaxRoutesPerHost caps routes registered by a single host.
	MaxRoutesPerHost = 64
	// MaxHosts caps concurrent host states tracked in memory.
	MaxHosts = 1024
	// DefaultIngressPerMinute caps external ingress requests per client address.
	DefaultIngressPerMinute = 180
	// DefaultHostControlPerMinute caps host control/poll requests per client address.
	DefaultHostControlPerMinute = 120
	// DefaultMaxPollWait bounds long-poll wait time per request.
	DefaultMaxPollWait = 25 * time.Second
	// DefaultMaxPollLimit caps envelopes returned in one poll response.
	DefaultMaxPollLimit = 50
	// wsWriteTimeout bounds WebSocket frame writes.
	wsWriteTimeout = 10 * time.Second
	// wsPingInterval keeps outbound host tunnels alive through proxies.
	wsPingInterval = 20 * time.Second
	// wsSilenceTimeout closes idle host sockets.
	wsSilenceTimeout = 60 * time.Second
	// wsMaxReadBytes caps one incoming control frame from a host.
	wsMaxReadBytes = 64 << 10
)

var (
	hostIDPattern  = regexp.MustCompile(`^[a-zA-Z0-9_-]{4,128}$`)
	routeIDPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{8,128}$`)
)

// Options configures a connector-ingress Service.
type Options struct {
	// HostAuthKey is the 32-byte key used to authenticate per-host bearer
	// tokens (see DeriveHostToken). Required.
	HostAuthKey []byte
	// Logger receives metadata-only connector_ingress.* events. Never logs
	// secrets or payload bytes.
	Logger *slog.Logger
	// ClientAddress extracts the rate-limit key for an HTTP request.
	ClientAddress func(*http.Request) string
	// Now overrides the clock for tests.
	Now func() time.Time
	// ReplayWindow overrides DefaultReplayWindow.
	ReplayWindow time.Duration
	// EnvelopeRetention overrides DefaultEnvelopeRetention (24h).
	EnvelopeRetention time.Duration
	// DeliveryLease overrides DefaultDeliveryLease.
	DeliveryLease time.Duration
	// MaxQueuedPerHost overrides DefaultMaxQueuedPerHost.
	MaxQueuedPerHost int
	// MaxQueuedBytesPerHost overrides DefaultMaxQueuedBytesPerHost.
	MaxQueuedBytesPerHost int
	// MaxPollWait overrides DefaultMaxPollWait.
	MaxPollWait time.Duration
	// IngressPerMinute overrides DefaultIngressPerMinute.
	IngressPerMinute int
	// HostControlPerMinute overrides DefaultHostControlPerMinute.
	HostControlPerMinute int
}

// RouteRegistration describes one external webhook route owned by a host.
type RouteRegistration struct {
	RouteID       string   `json:"route_id"`
	Provider      Provider `json:"provider"`
	SigningSecret string   `json:"signing_secret"`
}

type routeEntry struct {
	hostID        string
	routeID       string
	provider      Provider
	signingSecret string
	updatedAt     time.Time
}

type hostState struct {
	id        string
	queue     *hostQueue
	routes    map[string]struct{}
	notify    chan struct{}
	wsConn    *hostSocket
	wsSeq     uint64
	wsPending int
	pollers   int
	updated   time.Time
}

type hostSocket struct {
	conn    *websocket.Conn
	writeMu sync.Mutex
	notify  chan struct{}
	closed  chan struct{}
	once    sync.Once
}

func (hs *hostSocket) closeWithCode(code int, reason string) {
	hs.once.Do(func() {
		close(hs.closed)
		_ = hs.conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(code, reason),
			time.Now().Add(time.Second),
		)
		_ = hs.conn.Close()
	})
}

func (hs *hostSocket) writeJSON(v any) error {
	select {
	case <-hs.closed:
		return websocket.ErrCloseSent
	default:
	}
	hs.writeMu.Lock()
	defer hs.writeMu.Unlock()
	select {
	case <-hs.closed:
		return websocket.ErrCloseSent
	default:
	}
	if err := hs.conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout)); err != nil {
		return err
	}
	return hs.conn.WriteJSON(v)
}

func (hs *hostSocket) writePing() error {
	select {
	case <-hs.closed:
		return websocket.ErrCloseSent
	default:
	}
	return hs.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(wsWriteTimeout))
}

// Service implements external channel webhook ingress, HMAC verification,
// 24-hour bounded offline buffering, and outbound host tunnel delivery.
type Service struct {
	hostAuthKey           []byte
	logger                *slog.Logger
	clientAddress         func(*http.Request) string
	now                   func() time.Time
	replayWindow          time.Duration
	envelopeRetention     time.Duration
	deliveryLease         time.Duration
	maxQueuedPerHost      int
	maxQueuedBytesPerHost int
	maxPollWait           time.Duration
	ingressLimiter        *rateLimiter
	controlLimiter        *rateLimiter
	upgrader              websocket.Upgrader

	mu         sync.Mutex
	routes     map[string]routeEntry
	hosts      map[string]*hostState
	sockets    map[*hostSocket]struct{}
	nextWSSeq  uint64
	shutdown   bool
	shutdownCh chan struct{}
	wg         sync.WaitGroup
}

// New constructs a connector-ingress Service with bounded in-memory queues and
// rate limits.
func New(opts Options) (*Service, error) {
	if len(opts.HostAuthKey) < 16 {
		return nil, errors.New("connector ingress host auth key must be at least 16 bytes")
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	clientAddr := opts.ClientAddress
	if clientAddr == nil {
		clientAddr = func(r *http.Request) string { return r.RemoteAddr }
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	replayWindow := opts.ReplayWindow
	if replayWindow <= 0 {
		replayWindow = DefaultReplayWindow
	}
	retention := opts.EnvelopeRetention
	if retention <= 0 {
		retention = DefaultEnvelopeRetention
	}
	lease := opts.DeliveryLease
	if lease <= 0 {
		lease = DefaultDeliveryLease
	}
	maxCount := opts.MaxQueuedPerHost
	if maxCount <= 0 {
		maxCount = DefaultMaxQueuedPerHost
	}
	maxBytes := opts.MaxQueuedBytesPerHost
	if maxBytes <= 0 {
		maxBytes = DefaultMaxQueuedBytesPerHost
	}
	maxPoll := opts.MaxPollWait
	if maxPoll <= 0 {
		maxPoll = DefaultMaxPollWait
	}
	ingressRate := opts.IngressPerMinute
	if ingressRate <= 0 {
		ingressRate = DefaultIngressPerMinute
	}
	controlRate := opts.HostControlPerMinute
	if controlRate <= 0 {
		controlRate = DefaultHostControlPerMinute
	}
	keyCopy := append([]byte(nil), opts.HostAuthKey...)
	return &Service{
		hostAuthKey:           keyCopy,
		logger:                logger,
		clientAddress:         clientAddr,
		now:                   nowFn,
		replayWindow:          replayWindow,
		envelopeRetention:     retention,
		deliveryLease:         lease,
		maxQueuedPerHost:      maxCount,
		maxQueuedBytesPerHost: maxBytes,
		maxPollWait:           maxPoll,
		ingressLimiter:        newRateLimiter(ingressRate),
		controlLimiter:        newRateLimiter(controlRate),
		upgrader: websocket.Upgrader{
			ReadBufferSize:  16 * 1024,
			WriteBufferSize: 16 * 1024,
			CheckOrigin:     func(*http.Request) bool { return true },
		},
		routes:     make(map[string]routeEntry),
		hosts:      make(map[string]*hostState),
		sockets:    make(map[*hostSocket]struct{}),
		shutdownCh: make(chan struct{}),
	}, nil
}

// Register mounts the connector-ingress HTTP and WebSocket endpoints on mux.
func (s *Service) Register(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/connectors/ingress/{provider}/{routeId}", s.handleIngress)
	mux.HandleFunc("POST /v1/connectors/hosts/{hostId}/routes", s.handleRegisterRoutes)
	mux.HandleFunc("DELETE /v1/connectors/hosts/{hostId}/routes/{routeId}", s.handleDeleteRoute)
	mux.HandleFunc("GET /v1/connectors/hosts/{hostId}/poll", s.handleHostPoll)
	mux.HandleFunc("POST /v1/connectors/hosts/{hostId}/ack", s.handleHostAck)
	mux.HandleFunc("GET /v1/connectors/hosts/{hostId}/ws", s.handleHostWS)
}

// BeginShutdown marks the service as shutting down and closes shutdownCh so
// active HTTP long-poll handlers return immediately instead of blocking
// http.Server.Shutdown. Call Shutdown to close active outbound host WebSocket
// tunnels and wait for their goroutines to finish. Safe to call multiple times
// or concurrently with Shutdown.
func (s *Service) BeginShutdown() {
	s.mu.Lock()
	s.beginShutdownLocked()
	s.mu.Unlock()
}

func (s *Service) beginShutdownLocked() {
	if !s.shutdown {
		s.shutdown = true
		close(s.shutdownCh)
	}
}

// Shutdown closes active outbound host WebSocket tunnels and waits for pump
// goroutines to finish or ctx to expire.
func (s *Service) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	s.beginShutdownLocked()
	socks := make([]*hostSocket, 0, len(s.sockets))
	for hs := range s.sockets {
		socks = append(socks, hs)
	}
	s.mu.Unlock()

	var closeWG sync.WaitGroup
	for _, hs := range socks {
		closeWG.Add(1)
		go func(sock *hostSocket) {
			defer closeWG.Done()
			sock.closeWithCode(websocket.CloseGoingAway, "relay shutting down")
		}(hs)
	}
	done := make(chan struct{})
	go func() {
		closeWG.Wait()
		s.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// QueueStats returns the current bounded offline queue occupancy for hostID.
func (s *Service) QueueStats(hostID string) QueueStats {
	s.mu.Lock()
	defer s.mu.Unlock()
	h, ok := s.hosts[hostID]
	if !ok {
		return QueueStats{}
	}
	return h.queue.stats(s.now().UTC())
}

func (s *Service) handleIngress(w http.ResponseWriter, r *http.Request) {
	now := s.now().UTC()
	if !s.ingressLimiter.allow(s.clientAddress(r), now) {
		writeJSONError(w, http.StatusTooManyRequests, "rate_limited", "rate limit exceeded")
		return
	}
	provider, err := ParseProvider(r.PathValue("provider"))
	if err != nil {
		writeJSONError(w, http.StatusNotFound, "unknown_provider", "unsupported provider")
		return
	}
	routeID := strings.TrimSpace(r.PathValue("routeId"))
	if !routeIDPattern.MatchString(routeID) {
		writeJSONError(w, http.StatusNotFound, "route_not_found", "connector route not found")
		return
	}

	s.mu.Lock()
	route, found := s.routes[routeID]
	s.mu.Unlock()
	if !found || route.provider != provider {
		writeJSONError(w, http.StatusNotFound, "route_not_found", "connector route not found")
		return
	}

	if r.Body == nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_body", "request body is required")
		return
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, MaxIngressBodyBytes+1))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_body", "failed to read request body")
		return
	}
	if len(rawBody) > MaxIngressBodyBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds 1 MiB limit")
		return
	}

	if err := VerifySignature(provider, route.signingSecret, r.Header, rawBody, now, s.replayWindow); err != nil {
		s.logger.Warn("connector_ingress.signature_rejected",
			"host_id", route.hostID,
			"route_id", routeID,
			"provider", string(provider),
			"bytes", len(rawBody),
		)
		writeJSONError(w, http.StatusUnauthorized, "invalid_signature", "webhook signature verification failed")
		return
	}

	if provider == ProviderSlack {
		if challenge, ok := ExtractSlackURLVerification(rawBody); ok {
			s.logger.Info("connector_ingress.slack_url_verified",
				"host_id", route.hostID,
				"route_id", routeID,
			)
			writeJSON(w, http.StatusOK, map[string]string{"challenge": challenge})
			return
		}
	}

	if !json.Valid(rawBody) {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "webhook payload must be valid JSON")
		return
	}

	eventType, deliveryID := extractEventMetadata(provider, r.Header, rawBody)
	env := Envelope{
		EnvelopeID: newEnvelopeID(),
		HostID:     route.hostID,
		RouteID:    routeID,
		Provider:   provider,
		EventType:  eventType,
		DeliveryID: deliveryID,
		ReceivedAt: now,
		ExpiresAt:  now.Add(s.envelopeRetention),
		Headers:    extractSafeHeaders(provider, r.Header),
		Payload:    json.RawMessage(rawBody),
	}

	s.mu.Lock()
	currentRoute, stillExists := s.routes[routeID]
	if !stillExists || currentRoute.hostID != route.hostID || currentRoute.provider != provider {
		s.mu.Unlock()
		writeJSONError(w, http.StatusNotFound, "route_not_found", "connector route not found")
		return
	}
	host := s.ensureHostLocked(route.hostID, now)
	if host == nil {
		s.mu.Unlock()
		writeJSONError(w, http.StatusServiceUnavailable, "host_capacity_exceeded", "relay host capacity exceeded")
		return
	}
	enqueued, enqueueErr := host.queue.enqueue(env, now)
	var hostNotify, wsNotify chan struct{}
	if enqueueErr == nil && enqueued {
		hostNotify = host.notify
		if host.wsConn != nil {
			wsNotify = host.wsConn.notify
		}
	}
	s.mu.Unlock()

	if errors.Is(enqueueErr, ErrQueueFull) {
		s.logger.Warn("connector_ingress.queue_full",
			"host_id", route.hostID,
			"route_id", routeID,
			"provider", string(provider),
			"bytes", len(rawBody),
		)
		writeJSONError(w, http.StatusServiceUnavailable, "queue_full", "offline queue capacity exceeded for host")
		return
	}
	if enqueueErr != nil {
		writeJSONError(w, http.StatusInternalServerError, "enqueue_failed", "failed to buffer webhook envelope")
		return
	}
	signalChannel(hostNotify)
	signalChannel(wsNotify)

	s.logger.Info("connector_ingress.accepted",
		"host_id", route.hostID,
		"route_id", routeID,
		"provider", string(provider),
		"event_type", eventType,
		"duplicate", !enqueued,
		"bytes", len(rawBody),
	)
	writeJSON(w, http.StatusAccepted, map[string]any{
		"accepted":    true,
		"envelope_id": env.EnvelopeID,
		"duplicate":   !enqueued,
	})
}

func (s *Service) authenticateHost(w http.ResponseWriter, r *http.Request) (string, bool) {
	now := s.now().UTC()
	if !s.controlLimiter.allow(s.clientAddress(r), now) {
		writeJSONError(w, http.StatusTooManyRequests, "rate_limited", "rate limit exceeded")
		return "", false
	}
	hostID := strings.TrimSpace(r.PathValue("hostId"))
	if !hostIDPattern.MatchString(hostID) {
		writeJSONError(w, http.StatusBadRequest, "invalid_host_id", "invalid host identifier")
		return "", false
	}
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	token, ok := cutPrefixFold(authz, "Bearer ")
	if !ok || !VerifyHostToken(s.hostAuthKey, hostID, token) {
		writeJSONError(w, http.StatusUnauthorized, "unauthorized", "invalid host authentication token")
		return "", false
	}
	return hostID, true
}

type registerRoutesRequest struct {
	Routes []RouteRegistration `json:"routes"`
}

func (s *Service) handleRegisterRoutes(w http.ResponseWriter, r *http.Request) {
	hostID, ok := s.authenticateHost(w, r)
	if !ok {
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, MaxControlBodyBytes+1))
	if err != nil || len(body) > MaxControlBodyBytes {
		writeJSONError(w, http.StatusBadRequest, "invalid_body", "route registration payload is invalid or too large")
		return
	}
	var req registerRoutesRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "route registration body must be valid JSON")
		return
	}
	registered, err := s.registerRoutesForHost(hostID, req.Routes)
	if err != nil {
		status := http.StatusBadRequest
		code := "invalid_route"
		if errors.Is(err, errRouteConflict) {
			status = http.StatusConflict
			code = "route_conflict"
		} else if errors.Is(err, errCapacityExceeded) {
			status = http.StatusServiceUnavailable
			code = "capacity_exceeded"
		}
		writeJSONError(w, status, code, err.Error())
		return
	}
	s.logger.Info("connector_ingress.routes_registered", "host_id", hostID, "count", registered)
	writeJSON(w, http.StatusOK, map[string]any{"registered": registered})
}

var (
	errRouteConflict    = errors.New("route is owned by another host")
	errCapacityExceeded = errors.New("connector host or route capacity exceeded")
)

func (s *Service) registerRoutesForHost(hostID string, routes []RouteRegistration) (int, error) {
	if len(routes) == 0 || len(routes) > MaxRoutesPerHost {
		return 0, errors.New("routes must contain between 1 and 64 entries")
	}
	validated := make([]routeEntry, 0, len(routes))
	now := s.now().UTC()
	for _, rt := range routes {
		routeID := strings.TrimSpace(rt.RouteID)
		if !routeIDPattern.MatchString(routeID) {
			return 0, errors.New("invalid route_id format")
		}
		provider, err := ParseProvider(string(rt.Provider))
		if err != nil {
			return 0, err
		}
		secret := strings.TrimSpace(rt.SigningSecret)
		if len(secret) < 8 || len(secret) > 512 {
			return 0, errors.New("signing_secret must be between 8 and 512 characters")
		}
		validated = append(validated, routeEntry{
			hostID:        hostID,
			routeID:       routeID,
			provider:      provider,
			signingSecret: secret,
			updatedAt:     now,
		})
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	host := s.ensureHostLocked(hostID, now)
	if host == nil {
		return 0, errCapacityExceeded
	}
	newCount := len(host.routes)
	for _, entry := range validated {
		if existing, exists := s.routes[entry.routeID]; exists {
			if existing.hostID != hostID {
				return 0, errRouteConflict
			}
		} else {
			newCount++
		}
	}
	if newCount > MaxRoutesPerHost {
		return 0, errCapacityExceeded
	}
	for _, entry := range validated {
		s.routes[entry.routeID] = entry
		host.routes[entry.routeID] = struct{}{}
	}
	host.updated = now
	return len(validated), nil
}

func (s *Service) handleDeleteRoute(w http.ResponseWriter, r *http.Request) {
	hostID, ok := s.authenticateHost(w, r)
	if !ok {
		return
	}
	routeID := strings.TrimSpace(r.PathValue("routeId"))
	if !routeIDPattern.MatchString(routeID) {
		writeJSONError(w, http.StatusBadRequest, "invalid_route_id", "invalid route identifier")
		return
	}
	s.mu.Lock()
	entry, found := s.routes[routeID]
	if !found || entry.hostID != hostID {
		s.mu.Unlock()
		writeJSONError(w, http.StatusNotFound, "route_not_found", "connector route not found")
		return
	}
	delete(s.routes, routeID)
	if h, exists := s.hosts[hostID]; exists {
		delete(h.routes, routeID)
	}
	s.mu.Unlock()
	s.logger.Info("connector_ingress.route_deleted", "host_id", hostID, "route_id", routeID)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Service) handleHostPoll(w http.ResponseWriter, r *http.Request) {
	hostID, ok := s.authenticateHost(w, r)
	if !ok {
		return
	}
	limit := DefaultMaxPollLimit
	if rawLimit := strings.TrimSpace(r.URL.Query().Get("limit")); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed < 1 || parsed > DefaultMaxPollLimit {
			writeJSONError(w, http.StatusBadRequest, "invalid_limit", "limit must be between 1 and 50")
			return
		}
		limit = parsed
	}
	wait := time.Duration(0)
	if rawWait := strings.TrimSpace(r.URL.Query().Get("wait_ms")); rawWait != "" {
		parsed, err := strconv.Atoi(rawWait)
		if err != nil || parsed < 0 {
			writeJSONError(w, http.StatusBadRequest, "invalid_wait_ms", "wait_ms must be non-negative")
			return
		}
		wait = min(time.Duration(parsed)*time.Millisecond, s.maxPollWait)
	}

	now := s.now().UTC()
	s.mu.Lock()
	if s.shutdown {
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"envelopes": []Envelope{}})
		return
	}
	host := s.ensureHostLocked(hostID, now)
	if host == nil {
		s.mu.Unlock()
		writeJSONError(w, http.StatusServiceUnavailable, "host_capacity_exceeded", "relay host capacity exceeded")
		return
	}
	envelopes := host.queue.lease(limit, now)
	notify := host.notify
	waiting := len(envelopes) == 0 && wait > 0
	if waiting {
		host.pollers++
	}
	s.mu.Unlock()

	if waiting {
		defer func() {
			s.mu.Lock()
			host.pollers--
			s.mu.Unlock()
		}()
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-notify:
			s.mu.Lock()
			if !s.shutdown {
				if h, exists := s.hosts[hostID]; exists {
					envelopes = h.queue.lease(limit, s.now().UTC())
				}
			}
			s.mu.Unlock()
		case <-timer.C:
		case <-s.shutdownCh:
		case <-r.Context().Done():
			return
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"envelopes": envelopes,
	})
}

type ackRequest struct {
	EnvelopeIDs []string `json:"envelope_ids"`
}

func (s *Service) handleHostAck(w http.ResponseWriter, r *http.Request) {
	hostID, ok := s.authenticateHost(w, r)
	if !ok {
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, MaxControlBodyBytes+1))
	if err != nil || len(body) > MaxControlBodyBytes {
		writeJSONError(w, http.StatusBadRequest, "invalid_body", "ack payload is invalid or too large")
		return
	}
	var req ackRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "ack payload must be valid JSON")
		return
	}
	acked := s.ackEnvelopes(hostID, req.EnvelopeIDs)
	writeJSON(w, http.StatusOK, map[string]any{"acknowledged": acked})
}

func (s *Service) ackEnvelopes(hostID string, ids []string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	h, ok := s.hosts[hostID]
	if !ok {
		return 0
	}
	return h.queue.ack(ids)
}

type wsInboundMessage struct {
	Type        string              `json:"type"`
	EnvelopeIDs []string            `json:"envelope_ids,omitempty"`
	Routes      []RouteRegistration `json:"routes,omitempty"`
}

func isValidWSUpgradeRequest(r *http.Request) bool {
	return websocket.IsWebSocketUpgrade(r) &&
		strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key")) != "" &&
		strings.TrimSpace(r.Header.Get("Sec-WebSocket-Version")) == "13"
}

func (s *Service) handleHostWS(w http.ResponseWriter, r *http.Request) {
	hostID, ok := s.authenticateHost(w, r)
	if !ok {
		return
	}
	if !isValidWSUpgradeRequest(r) {
		// Delegate malformed/non-upgrade requests to the upgrader for standard
		// 400 error responses without disturbing an active host tunnel.
		if conn, err := s.upgrader.Upgrade(w, r, nil); err == nil {
			_ = conn.Close()
		}
		return
	}

	now := s.now().UTC()
	s.mu.Lock()
	if s.shutdown {
		s.mu.Unlock()
		writeJSONError(w, http.StatusServiceUnavailable, "relay_shutting_down", "relay shutting down")
		return
	}
	host := s.ensureHostLocked(hostID, now)
	if host == nil {
		s.mu.Unlock()
		writeJSONError(w, http.StatusServiceUnavailable, "host_capacity_exceeded", "relay host capacity exceeded")
		return
	}
	// Reserve the monotonic tunnel generation and detach any prior socket
	// before writing HTTP 101 so an earlier Upgrade goroutine can never race
	// past a newer reconnect and evict the newer tunnel.
	s.nextWSSeq++
	seq := s.nextWSSeq
	host.wsSeq = seq
	host.wsPending++
	replaced := host.wsConn
	host.wsConn = nil
	s.wg.Add(1)
	s.mu.Unlock()

	if replaced != nil {
		replaced.closeWithCode(websocket.CloseNormalClosure, "replaced by newer host tunnel")
	}

	pendingReleased := false
	defer func() {
		if !pendingReleased {
			s.mu.Lock()
			if h, exists := s.hosts[hostID]; exists && h.wsPending > 0 {
				h.wsPending--
			}
			s.mu.Unlock()
		}
		s.wg.Done()
	}()

	conn, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	hs := &hostSocket{
		conn:   conn,
		notify: make(chan struct{}, 1),
		closed: make(chan struct{}),
	}

	s.mu.Lock()
	if h, exists := s.hosts[hostID]; exists && h.wsPending > 0 {
		h.wsPending--
	}
	pendingReleased = true
	if s.shutdown {
		s.mu.Unlock()
		hs.closeWithCode(websocket.CloseGoingAway, "relay shutting down")
		return
	}
	h, exists := s.hosts[hostID]
	if !exists || h.wsSeq != seq {
		s.mu.Unlock()
		hs.closeWithCode(websocket.CloseNormalClosure, "replaced by newer host tunnel")
		return
	}
	h.wsConn = hs
	s.sockets[hs] = struct{}{}
	s.mu.Unlock()

	s.logger.Info("connector_ingress.host_connected", "host_id", hostID)
	defer func() {
		hs.closeWithCode(websocket.CloseNormalClosure, "")
		s.mu.Lock()
		delete(s.sockets, hs)
		if h, exists := s.hosts[hostID]; exists && h.wsConn == hs {
			h.wsConn = nil
		}
		s.mu.Unlock()
		s.logger.Info("connector_ingress.host_disconnected", "host_id", hostID)
	}()

	conn.SetReadLimit(wsMaxReadBytes)
	_ = conn.SetReadDeadline(time.Now().Add(wsSilenceTimeout))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(wsSilenceTimeout))
	})

	pumpDone := make(chan struct{})
	go func() {
		defer close(pumpDone)
		s.pumpHostWS(hostID, hs)
	}()

	for {
		msgType, data, readErr := conn.ReadMessage()
		if readErr != nil {
			hs.closeWithCode(websocket.CloseNormalClosure, "")
			break
		}
		_ = conn.SetReadDeadline(time.Now().Add(wsSilenceTimeout))
		if msgType != websocket.TextMessage {
			continue
		}
		var frame wsInboundMessage
		if err := json.Unmarshal(data, &frame); err != nil {
			continue
		}
		switch frame.Type {
		case "ack":
			acked := s.ackEnvelopes(hostID, frame.EnvelopeIDs)
			if acked > 0 {
				signalChannel(hs.notify)
			}
		case "register_routes":
			registered, regErr := s.registerRoutesForHost(hostID, frame.Routes)
			var writeErr error
			if regErr != nil {
				writeErr = hs.writeJSON(map[string]any{"type": "error", "message": regErr.Error()})
			} else {
				writeErr = hs.writeJSON(map[string]any{"type": "routes_registered", "registered": registered})
			}
			if writeErr != nil {
				hs.closeWithCode(websocket.CloseGoingAway, "write failed")
				goto done
			}
		case "ping":
			if err := hs.writeJSON(map[string]any{"type": "pong"}); err != nil {
				hs.closeWithCode(websocket.CloseGoingAway, "write failed")
				goto done
			}
		}
	}
done:
	<-pumpDone
}

func (s *Service) releaseLeases(hostID string, leaseID uint64, ids []string, failed *hostSocket) {
	if leaseID == 0 || len(ids) == 0 {
		return
	}
	var hostNotify, wsNotify chan struct{}
	s.mu.Lock()
	if h, exists := s.hosts[hostID]; exists {
		if h.queue.releaseLease(leaseID, ids) > 0 {
			hostNotify = h.notify
			if h.wsConn != nil && h.wsConn != failed {
				wsNotify = h.wsConn.notify
			}
		}
	}
	s.mu.Unlock()
	signalChannel(hostNotify)
	signalChannel(wsNotify)
}

func (s *Service) pumpHostWS(hostID string, hs *hostSocket) {
	pingTicker := time.NewTicker(wsPingInterval)
	defer pingTicker.Stop()
	// Check immediately on connect for any offline-buffered envelopes, then on
	// every notification or lease retry interval.
	retryInterval := max(s.deliveryLease/2, 50*time.Millisecond)
	retryTicker := time.NewTicker(retryInterval)
	defer retryTicker.Stop()

	flush := func() bool {
		for {
			select {
			case <-hs.closed:
				return false
			default:
			}
			s.mu.Lock()
			select {
			case <-hs.closed:
				s.mu.Unlock()
				return false
			default:
			}
			h, exists := s.hosts[hostID]
			var (
				batch   []Envelope
				leaseID uint64
			)
			if !s.shutdown && exists && h.wsConn == hs {
				batch, leaseID = h.queue.leaseWithID(DefaultMaxPollLimit, s.now().UTC())
			}
			s.mu.Unlock()
			if len(batch) == 0 {
				return true
			}
			for i, env := range batch {
				if err := hs.writeJSON(map[string]any{
					"type":     "envelope",
					"envelope": env,
				}); err != nil {
					unsent := make([]string, 0, len(batch)-i)
					for _, rem := range batch[i:] {
						unsent = append(unsent, rem.EnvelopeID)
					}
					s.releaseLeases(hostID, leaseID, unsent, hs)
					hs.closeWithCode(websocket.CloseGoingAway, "write failed")
					return false
				}
			}
		}
	}

	if !flush() {
		return
	}
	for {
		select {
		case <-hs.closed:
			return
		case <-hs.notify:
			if !flush() {
				return
			}
		case <-retryTicker.C:
			if !flush() {
				return
			}
		case <-pingTicker.C:
			if err := hs.writePing(); err != nil {
				hs.closeWithCode(websocket.CloseGoingAway, "ping failed")
				return
			}
		}
	}
}

func signalChannel(ch chan struct{}) {
	if ch == nil {
		return
	}
	select {
	case ch <- struct{}{}:
	default:
	}
}

func (s *Service) ensureHostLocked(hostID string, now time.Time) *hostState {
	if h, ok := s.hosts[hostID]; ok {
		h.updated = now
		return h
	}
	if len(s.hosts) >= MaxHosts {
		// Evict idle offline hosts that hold no routes, no active pollers, and
		// no queued envelopes.
		for id, h := range s.hosts {
			if h.wsConn == nil && h.wsPending == 0 && h.pollers == 0 && len(h.routes) == 0 && h.queue.stats(now).Count == 0 {
				delete(s.hosts, id)
				if len(s.hosts) < MaxHosts {
					break
				}
			}
		}
		if len(s.hosts) >= MaxHosts {
			return nil
		}
	}
	h := &hostState{
		id:      hostID,
		queue:   newHostQueue(s.maxQueuedPerHost, s.maxQueuedBytesPerHost, s.deliveryLease),
		routes:  make(map[string]struct{}),
		notify:  make(chan struct{}, 1),
		updated: now,
	}
	s.hosts[hostID] = h
	return h
}

func extractEventMetadata(provider Provider, headers http.Header, rawBody []byte) (eventType, deliveryID string) {
	switch provider {
	case ProviderSlack:
		var body struct {
			Type    string `json:"type"`
			EventID string `json:"event_id"`
			Event   struct {
				Type string `json:"type"`
			} `json:"event"`
		}
		if json.Unmarshal(rawBody, &body) == nil {
			if body.Event.Type != "" {
				eventType = body.Event.Type
			} else {
				eventType = body.Type
			}
			deliveryID = strings.TrimSpace(body.EventID)
		}
	case ProviderGitHub:
		eventType = strings.TrimSpace(headers.Get("X-GitHub-Event"))
		deliveryID = strings.TrimSpace(headers.Get("X-GitHub-Delivery"))
	case ProviderLinear:
		eventType = strings.TrimSpace(headers.Get("Linear-Event"))
		deliveryID = strings.TrimSpace(headers.Get("Linear-Delivery"))
		if eventType == "" {
			var body struct {
				Type   string `json:"type"`
				Action string `json:"action"`
			}
			if json.Unmarshal(rawBody, &body) == nil {
				if body.Type != "" && body.Action != "" {
					eventType = body.Type + "." + body.Action
				} else {
					eventType = body.Type
				}
			}
		}
	}
	if len(eventType) > 120 {
		eventType = eventType[:120]
	}
	if len(deliveryID) > 160 {
		deliveryID = deliveryID[:160]
	}
	return eventType, deliveryID
}

func extractSafeHeaders(provider Provider, headers http.Header) map[string]string {
	var allow []string
	switch provider {
	case ProviderSlack:
		allow = []string{"X-Slack-Request-Timestamp", "X-Slack-Retry-Num", "X-Slack-Retry-Reason"}
	case ProviderGitHub:
		allow = []string{"X-GitHub-Event", "X-GitHub-Delivery", "X-GitHub-Hook-Installation-Target-Type"}
	case ProviderLinear:
		allow = []string{"Linear-Delivery", "Linear-Event"}
	}
	out := make(map[string]string, len(allow))
	for _, name := range allow {
		if val := strings.TrimSpace(headers.Get(name)); val != "" {
			if len(val) > 200 {
				val = val[:200]
			}
			out[name] = val
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func newEnvelopeID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return "cenv_" + hex.EncodeToString(b)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}

const defaultMaxRateLimitBuckets = 16384

type rateLimiter struct {
	perMinute  float64
	maxBuckets int
	mu         sync.Mutex
	buckets    map[string]*tokenBucket
	lastSweep  time.Time
}

type tokenBucket struct {
	tokens  float64
	updated time.Time
}

func newRateLimiter(perMinute int) *rateLimiter {
	return newBoundedRateLimiter(perMinute, defaultMaxRateLimitBuckets)
}

func newBoundedRateLimiter(perMinute, maxBuckets int) *rateLimiter {
	if maxBuckets <= 0 {
		maxBuckets = defaultMaxRateLimitBuckets
	}
	return &rateLimiter{
		perMinute:  float64(perMinute),
		maxBuckets: maxBuckets,
		buckets:    make(map[string]*tokenBucket),
	}
}

func (l *rateLimiter) sweepExpiredLocked(now time.Time) {
	for k, b := range l.buckets {
		if now.Sub(b.updated) >= time.Minute {
			delete(l.buckets, k)
		}
	}
	l.lastSweep = now
}

func (l *rateLimiter) evictExcessLocked() {
	target := (l.maxBuckets * 3) / 4
	if target >= l.maxBuckets {
		target = l.maxBuckets - 1
	}
	threshold := max(l.perMinute-1, 1)
	for k, b := range l.buckets {
		if len(l.buckets) <= target {
			return
		}
		if b.tokens >= threshold {
			delete(l.buckets, k)
		}
	}
	if len(l.buckets) <= target {
		return
	}
	type agedBucket struct {
		key     string
		updated time.Time
	}
	aged := make([]agedBucket, 0, len(l.buckets))
	for k, b := range l.buckets {
		aged = append(aged, agedBucket{key: k, updated: b.updated})
	}
	slices.SortFunc(aged, func(a, b agedBucket) int {
		return cmp.Compare(a.updated.UnixNano(), b.updated.UnixNano())
	})
	drop := len(l.buckets) - target
	for i := range drop {
		delete(l.buckets, aged[i].key)
	}
}

func (l *rateLimiter) allow(key string, now time.Time) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.lastSweep.IsZero() {
		l.lastSweep = now
	} else if now.Sub(l.lastSweep) >= time.Minute {
		l.sweepExpiredLocked(now)
	}
	b, ok := l.buckets[key]
	if !ok {
		if len(l.buckets) >= l.maxBuckets {
			l.sweepExpiredLocked(now)
			if len(l.buckets) >= l.maxBuckets {
				l.evictExcessLocked()
			}
		}
		b = &tokenBucket{tokens: l.perMinute, updated: now}
		l.buckets[key] = b
	}
	if elapsed := now.Sub(b.updated); elapsed > 0 {
		b.tokens = min(l.perMinute, b.tokens+elapsed.Minutes()*l.perMinute)
		b.updated = now
	}
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}
