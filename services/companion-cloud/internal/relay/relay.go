package relay

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/entitlement"
	"github.com/oldwinter/lingerx-companion-cloud/internal/httpx"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

const (
	// MaxFrameBytes is the maximum binary WebSocket payload forwarded per frame.
	MaxFrameBytes = 70000
	// MaxControlBytes bounds JSON control frames on /v1/host.
	MaxControlBytes = 4096

	DefaultHandshakeTimeout = 10 * time.Second
	DefaultSilenceTimeout   = 60 * time.Second
	DefaultPingInterval     = 20 * time.Second
	DefaultDataDialTimeout  = 15 * time.Second
	DefaultWriteTimeout     = 10 * time.Second

	// WebSocket close codes compatible with linger-mobile/1 clients.
	CloseNormal      = 1000
	CloseProtocol    = 4400
	CloseRefused     = 4403
	CloseHostOffline = 4404
	CloseHostSilent  = 4408
	CloseTooLarge    = 4413
	CloseRateLimited = 4429

	// EntitlementHeader carries an optional offline-verifiable LGRENT1 token.
	EntitlementHeader = "X-Companion-Entitlement"
	// PeerHostHeader optionally identifies a peer host dialing /v1/connect/{host_id}
	// for peer-to-peer Noise_XK splicing so revoked peers are rejected before splice.
	PeerHostHeader = "X-Peer-Host-Id"
)

// Options configures the clean-room blind WebSocket Relay.
type Options struct {
	Identity             *Identity
	DB                   *storage.DB
	Auth                 *auth.Service
	PeerBlockChecker     func(ctx context.Context, ownerHostID, peerHostID string) bool
	PeerHostOwnerChecker func(ctx context.Context, userID, hostID string) bool
	PeerUserHostsLookup  func(ctx context.Context, userID string) ([]string, error)
	PublicURL            string
	PublicHost           string
	SPKIPins             []string
	TrustProxyHeaders    bool
	RequireEntitlement   bool
	Entitlements         *entitlement.Service
	HandshakeTimeout     time.Duration
	SilenceTimeout       time.Duration
	PingInterval         time.Duration
	DataDialTimeout      time.Duration
	WriteTimeout         time.Duration
	MaxSplicesPerHost    int
}

type controlMessage struct {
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
	Spares           bool   `json:"spares,omitempty"`
}

type pendingKind int

const (
	pendingOpen pendingKind = iota
	pendingSpare
)

type pendingDataSocket struct {
	hostID   string
	host     *hostSession
	ticket   string
	kind     pendingKind
	deliver  chan *websocket.Conn
	deadline time.Time
}

type parkedSpare struct {
	conn     *websocket.Conn
	stopPing chan struct{}
	pingDone chan struct{}
}

type activeSplice struct {
	phoneConn *websocket.Conn
	hostConn  *websocket.Conn
	closeOnce sync.Once
}

func (s *activeSplice) terminate(code int, reason string) {
	s.closeOnce.Do(func() {
		sendCloseFrame(s.phoneConn, code, reason)
		sendCloseFrame(s.hostConn, code, reason)
		_ = s.phoneConn.Close()
		_ = s.hostConn.Close()
	})
}

type hostSession struct {
	hostID      string
	ownerUserID string
	conn        *websocket.Conn
	spares      bool
	writeMu     sync.Mutex

	mu        sync.Mutex
	closed    bool
	revoked   bool
	spare     *parkedSpare
	splices   map[*activeSplice]struct{}
	closedCh  chan struct{}
	revokedCh chan struct{}
}

func newHostSession(hostID, ownerUserID string, conn *websocket.Conn, spares bool) *hostSession {
	return &hostSession{
		hostID:      hostID,
		ownerUserID: ownerUserID,
		conn:        conn,
		spares:      spares,
		splices:     map[*activeSplice]struct{}{},
		closedCh:    make(chan struct{}),
		revokedCh:   make(chan struct{}),
	}
}

func (h *hostSession) sendJSON(msg controlMessage, timeout time.Duration) error {
	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	_ = h.conn.SetWriteDeadline(time.Now().Add(timeout))
	return h.conn.WriteJSON(msg)
}

func (h *hostSession) sendPing(timeout time.Duration) error {
	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	return h.conn.WriteControl(websocket.PingMessage, []byte("ping"), time.Now().Add(timeout))
}

func (h *hostSession) parkSpare(conn *websocket.Conn, pingInterval, writeTimeout time.Duration) bool {
	h.mu.Lock()
	if h.closed || h.revoked {
		h.mu.Unlock()
		sendCloseFrame(conn, CloseRefused, "host_closed")
		_ = conn.Close()
		return false
	}
	prev := h.spare
	ps := &parkedSpare{
		conn:     conn,
		stopPing: make(chan struct{}),
		pingDone: make(chan struct{}),
	}
	h.spare = ps
	h.mu.Unlock()

	if prev != nil {
		close(prev.stopPing)
		<-prev.pingDone
		sendCloseFrame(prev.conn, CloseNormal, "spare_replaced")
		_ = prev.conn.Close()
	}

	go func() {
		defer close(ps.pingDone)
		ticker := time.NewTicker(pingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ps.stopPing:
				return
			case <-h.closedCh:
				return
			case <-ticker.C:
				if err := ps.conn.WriteControl(websocket.PingMessage, []byte("spare"), time.Now().Add(writeTimeout)); err != nil {
					h.evictSpare(ps)
					_ = ps.conn.Close()
					return
				}
			}
		}
	}()
	return true
}

func (h *hostSession) evictSpare(target *parkedSpare) {
	h.mu.Lock()
	if h.spare == target {
		h.spare = nil
	}
	h.mu.Unlock()
}

func (h *hostSession) claimSpare() *websocket.Conn {
	h.mu.Lock()
	ps := h.spare
	h.spare = nil
	h.mu.Unlock()
	if ps == nil {
		return nil
	}
	close(ps.stopPing)
	<-ps.pingDone
	return ps.conn
}

func (h *hostSession) registerSplice(sp *activeSplice, maxSplices int) (bool, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.revoked || h.closed {
		return false, false
	}
	if maxSplices > 0 && len(h.splices) >= maxSplices {
		return false, true
	}
	h.splices[sp] = struct{}{}
	return true, false
}

func (h *hostSession) unregisterSplice(sp *activeSplice) {
	h.mu.Lock()
	delete(h.splices, sp)
	h.mu.Unlock()
}

func (h *hostSession) closeControlOnly() {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	ps := h.spare
	h.spare = nil
	close(h.closedCh)
	h.mu.Unlock()

	if ps != nil {
		close(ps.stopPing)
		<-ps.pingDone
		sendCloseFrame(ps.conn, CloseHostOffline, "host_disconnected")
		_ = ps.conn.Close()
	}
	_ = h.conn.Close()
}

func (h *hostSession) revokeAll(writeTimeout time.Duration) int {
	// Best-effort revoke notification to the host before closing sockets.
	_ = h.sendJSON(controlMessage{Type: "revoke"}, min(writeTimeout, time.Second))

	h.mu.Lock()
	alreadyRevoked := h.revoked
	h.revoked = true
	if !alreadyRevoked {
		close(h.revokedCh)
	}
	if !h.closed {
		h.closed = true
		close(h.closedCh)
	}
	ps := h.spare
	h.spare = nil
	splices := make([]*activeSplice, 0, len(h.splices))
	for sp := range h.splices {
		splices = append(splices, sp)
		delete(h.splices, sp)
	}
	h.mu.Unlock()

	if ps != nil {
		close(ps.stopPing)
		<-ps.pingDone
		sendCloseFrame(ps.conn, CloseRefused, "host_revoked")
		_ = ps.conn.Close()
	}
	for _, sp := range splices {
		sp.terminate(CloseRefused, "host_revoked")
	}
	sendCloseFrame(h.conn, CloseRefused, "host_revoked")
	_ = h.conn.Close()
	return len(splices)
}

// Relay is a clean-room blind WebSocket relay compatible with linger-mobile/1
// hosts and mobile clients. It never decrypts, inspects, or stores binary frames.
type Relay struct {
	opts     Options
	upgrader websocket.Upgrader

	mu           sync.RWMutex
	hosts        map[string]*hostSession
	hostOwners   map[string]string
	revokedHosts map[string]time.Time
	pending      map[string]*pendingDataSocket
	closed       bool
}

// New creates a new Relay instance.
func New(opts Options) (*Relay, error) {
	if opts.Identity == nil {
		id, err := GenerateIdentity()
		if err != nil {
			return nil, err
		}
		opts.Identity = id
	}
	if opts.HandshakeTimeout <= 0 {
		opts.HandshakeTimeout = DefaultHandshakeTimeout
	}
	if opts.SilenceTimeout <= 0 {
		opts.SilenceTimeout = DefaultSilenceTimeout
	}
	if opts.PingInterval <= 0 {
		opts.PingInterval = DefaultPingInterval
	}
	if opts.DataDialTimeout <= 0 {
		opts.DataDialTimeout = DefaultDataDialTimeout
	}
	if opts.WriteTimeout <= 0 {
		opts.WriteTimeout = DefaultWriteTimeout
	}
	if opts.MaxSplicesPerHost <= 0 {
		opts.MaxSplicesPerHost = 64
	}
	r := &Relay{
		opts: opts,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  16 * 1024,
			WriteBufferSize: 16 * 1024,
			// Binary frames are end-to-end Noise_XK encrypted to the host static key.
			CheckOrigin: func(*http.Request) bool { return true },
		},
		hosts:        map[string]*hostSession{},
		hostOwners:   map[string]string{},
		revokedHosts: map[string]time.Time{},
		pending:      map[string]*pendingDataSocket{},
	}
	if opts.DB != nil {
		if err := r.loadPersistedHosts(context.Background()); err != nil {
			return nil, fmt.Errorf("load persisted relay hosts: %w", err)
		}
	}
	return r, nil
}

func (r *Relay) loadPersistedHosts(ctx context.Context) error {
	rows, err := r.opts.DB.Query(ctx, `SELECT host_id, owner_user_id, revoked_at FROM relay_hosts`)
	if err != nil {
		return err
	}
	defer rows.Close()

	r.mu.Lock()
	defer r.mu.Unlock()
	for rows.Next() {
		var (
			hostID      string
			ownerUserID string
			revokedAt   sql.NullString
		)
		if err := rows.Scan(&hostID, &ownerUserID, &revokedAt); err != nil {
			return err
		}
		if !isValidHostID(hostID) {
			continue
		}
		r.hostOwners[hostID] = strings.TrimSpace(ownerUserID)
		if revokedAt.Valid && strings.TrimSpace(revokedAt.String) != "" {
			if ts, parseErr := time.Parse(time.RFC3339Nano, strings.TrimSpace(revokedAt.String)); parseErr == nil {
				r.revokedHosts[hostID] = ts.UTC()
			} else {
				r.revokedHosts[hostID] = time.Now().UTC()
			}
		}
	}
	return rows.Err()
}

func (r *Relay) lookupHostRecord(ctx context.Context, hostID string) (exists bool, ownerUserID string, revoked bool, err error) {
	r.mu.RLock()
	if h := r.hosts[hostID]; h != nil {
		exists = true
		ownerUserID = h.ownerUserID
	}
	if persistedOwner, ok := r.hostOwners[hostID]; ok {
		exists = true
		if ownerUserID == "" {
			ownerUserID = persistedOwner
		}
	}
	if _, isRev := r.revokedHosts[hostID]; isRev {
		exists = true
		revoked = true
	}
	r.mu.RUnlock()

	if r.opts.DB == nil {
		return exists, ownerUserID, revoked, nil
	}

	var (
		dbOwner   string
		dbRevoked sql.NullString
	)
	qErr := r.opts.DB.QueryRow(ctx,
		`SELECT owner_user_id, revoked_at FROM relay_hosts WHERE host_id = ?`,
		hostID,
	).Scan(&dbOwner, &dbRevoked)
	if qErr != nil {
		if errors.Is(qErr, sql.ErrNoRows) {
			return exists, ownerUserID, revoked, nil
		}
		return false, "", false, qErr
	}
	exists = true
	dbOwner = strings.TrimSpace(dbOwner)
	if dbOwner != "" {
		ownerUserID = dbOwner
	}
	if dbRevoked.Valid && strings.TrimSpace(dbRevoked.String) != "" {
		revoked = true
	}
	r.mu.Lock()
	if dbOwner != "" {
		r.hostOwners[hostID] = dbOwner
	} else if _, ok := r.hostOwners[hostID]; !ok {
		r.hostOwners[hostID] = ""
	}
	if revoked {
		if _, ok := r.revokedHosts[hostID]; !ok {
			if ts, parseErr := time.Parse(time.RFC3339Nano, strings.TrimSpace(dbRevoked.String)); parseErr == nil {
				r.revokedHosts[hostID] = ts.UTC()
			} else {
				r.revokedHosts[hostID] = time.Now().UTC()
			}
		}
	}
	r.mu.Unlock()
	return exists, ownerUserID, revoked, nil
}

func (r *Relay) persistHostRegistration(ctx context.Context, hostID, ownerUserID string) error {
	if r.opts.DB == nil {
		return nil
	}
	nowStr := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := r.opts.DB.Exec(ctx,
		`INSERT INTO relay_hosts (host_id, owner_user_id, created_at, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(host_id) DO UPDATE SET
		   owner_user_id = CASE
		     WHEN relay_hosts.owner_user_id = '' AND excluded.owner_user_id != '' THEN excluded.owner_user_id
		     ELSE relay_hosts.owner_user_id
		   END,
		   updated_at = excluded.updated_at`,
		hostID, strings.TrimSpace(ownerUserID), nowStr, nowStr,
	)
	return err
}

func (r *Relay) persistHostRevocation(ctx context.Context, hostID, ownerUserID string, revokedAt time.Time) error {
	if r.opts.DB == nil {
		return nil
	}
	tsStr := revokedAt.UTC().Format(time.RFC3339Nano)
	_, err := r.opts.DB.Exec(ctx,
		`INSERT INTO relay_hosts (host_id, owner_user_id, revoked_at, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(host_id) DO UPDATE SET
		   owner_user_id = CASE
		     WHEN relay_hosts.owner_user_id = '' AND excluded.owner_user_id != '' THEN excluded.owner_user_id
		     ELSE relay_hosts.owner_user_id
		   END,
		   revoked_at = excluded.revoked_at,
		   updated_at = excluded.updated_at`,
		hostID, strings.TrimSpace(ownerUserID), tsStr, tsStr, tsStr,
	)
	return err
}

// Identity returns the Relay's static Ed25519 identity.
func (r *Relay) Identity() *Identity {
	return r.opts.Identity
}

// RegisterRoutes attaches relay HTTP and WebSocket endpoints to mux.
func (r *Relay) RegisterRoutes(mux *http.ServeMux, authSvc *auth.Service) {
	mux.HandleFunc("GET /v1/relay/info", r.handleInfo)
	mux.HandleFunc("GET /v1/host", r.handleHostControl)
	mux.HandleFunc("GET /v1/host/data/{conn}", r.handleHostData)
	mux.HandleFunc("GET /v1/connect/{host_id}", r.handleConnect)
	if authSvc != nil {
		mux.HandleFunc("POST /v1/relay/hosts/{host_id}/revoke", authSvc.RequireAuth(r.handleRevokeHost))
	} else {
		mux.HandleFunc("POST /v1/relay/hosts/{host_id}/revoke", r.handleRevokeHost)
	}
}

// Close shuts down all registered hosts and active splices cleanly.
func (r *Relay) Close() {
	r.mu.Lock()
	r.closed = true
	sessions := make([]*hostSession, 0, len(r.hosts))
	for k, h := range r.hosts {
		sessions = append(sessions, h)
		delete(r.hosts, k)
	}
	for k, p := range r.pending {
		delete(r.pending, k)
		if p.deliver != nil {
			close(p.deliver)
		}
	}
	r.mu.Unlock()

	for _, h := range sessions {
		h.revokeAll(r.opts.WriteTimeout)
	}
}

// RevokeHost disconnects a registered host, drops any parked spare socket and
// pending dials, immediately terminates all active spliced connections, and
// blocks subsequent re-registration of hostID until explicitly cleared.
func (r *Relay) RevokeHost(hostID string) int {
	now := time.Now().UTC()
	r.mu.Lock()
	r.revokedHosts[hostID] = now
	ownerID := r.hostOwners[hostID]
	h := r.hosts[hostID]
	if h != nil && ownerID == "" {
		ownerID = h.ownerUserID
	}
	delete(r.hosts, hostID)
	for connID, p := range r.pending {
		if p.hostID == hostID {
			delete(r.pending, connID)
			if p.deliver != nil {
				close(p.deliver)
			}
		}
	}
	r.mu.Unlock()

	if r.opts.DB != nil && isValidHostID(hostID) {
		_ = r.persistHostRevocation(context.Background(), hostID, ownerID, now)
	}

	if h == nil {
		return 0
	}
	return h.revokeAll(r.opts.WriteTimeout)
}

// IsHostRevoked reports whether hostID has been revoked and blocked from
// re-registering on the Relay.
func (r *Relay) IsHostRevoked(hostID string) bool {
	r.mu.RLock()
	_, ok := r.revokedHosts[hostID]
	r.mu.RUnlock()
	if ok {
		return true
	}
	if r.opts.DB == nil || !isValidHostID(hostID) {
		return false
	}
	_, _, revoked, err := r.lookupHostRecord(context.Background(), hostID)
	return err == nil && revoked
}

// IsHostOnline reports whether hostID currently has an active control link.
func (r *Relay) IsHostOnline(hostID string) bool {
	r.mu.RLock()
	_, ok := r.hosts[hostID]
	r.mu.RUnlock()
	return ok
}

func (r *Relay) handleInfo(w http.ResponseWriter, req *http.Request) {
	relayURL := strings.TrimRight(strings.TrimSpace(r.opts.PublicURL), "/")
	if relayURL == "" {
		scheme := "ws"
		if req.TLS != nil || (r.opts.TrustProxyHeaders && strings.EqualFold(req.Header.Get("X-Forwarded-Proto"), "https")) {
			scheme = "wss"
		}
		host := strings.TrimSpace(r.opts.PublicHost)
		if host == "" {
			host = req.Host
		}
		relayURL = scheme + "://" + host
	}
	pins := r.opts.SPKIPins
	if pins == nil {
		pins = []string{}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"relay_url":         relayURL,
		"static_public_key": r.opts.Identity.PublicKeyBase64(),
		"spki_pins":         pins,
	})
}

func (r *Relay) handleRevokeHost(w http.ResponseWriter, req *http.Request) {
	p, ok := auth.PrincipalFromContext(req.Context())
	if !ok || strings.TrimSpace(p.UserID) == "" {
		httpx.WriteError(w, http.StatusUnauthorized, "UNAUTHORIZED", "authentication required to revoke a relay host")
		return
	}
	hostID := strings.TrimSpace(req.PathValue("host_id"))
	if !isValidHostID(hostID) {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_HOST_ID", "host_id must be 32 lowercase hex characters")
		return
	}
	exists, ownerID, _, err := r.lookupHostRecord(req.Context(), hostID)
	if err != nil {
		httpx.WriteError(w, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to verify relay host ownership")
		return
	}
	if !exists {
		httpx.WriteError(w, http.StatusNotFound, "HOST_NOT_FOUND", "relay host not found")
		return
	}
	if ownerID == "" || ownerID != p.UserID {
		httpx.WriteError(w, http.StatusForbidden, "HOST_FORBIDDEN", "host belongs to another account or has no verified owner")
		return
	}
	disconnected := r.RevokeHost(hostID)
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"revoked":              true,
		"host_id":              hostID,
		"disconnected_splices": disconnected,
	})
}

func (r *Relay) authorizeHostConnection(req *http.Request) (string, int, string, string) {
	if strings.TrimSpace(req.Header.Get(EntitlementHeader)) != "" || r.opts.RequireEntitlement {
		return r.authorizeEntitlement(req)
	}
	authHeader := strings.TrimSpace(req.Header.Get("Authorization"))
	if authHeader == "" {
		return "", 0, "", ""
	}
	rawToken := auth.ExtractBearerToken(authHeader)
	if rawToken == "" || r.opts.Auth == nil {
		return "", http.StatusUnauthorized, "UNAUTHORIZED", "invalid bearer token"
	}
	principal, err := r.opts.Auth.Authenticate(req.Context(), rawToken)
	if err != nil {
		return "", http.StatusUnauthorized, "UNAUTHORIZED", "invalid or revoked session token"
	}
	return principal.UserID, 0, "", ""
}

func (r *Relay) authorizeEntitlement(req *http.Request) (string, int, string, string) {
	raw := strings.TrimSpace(req.Header.Get(EntitlementHeader))
	if raw == "" {
		if !r.opts.RequireEntitlement {
			return "", 0, "", ""
		}
		return "", http.StatusUnauthorized, "ENTITLEMENT_REQUIRED", "missing X-Companion-Entitlement header"
	}
	if r.opts.Entitlements == nil {
		return "", http.StatusForbidden, "ENTITLEMENT_UNAVAILABLE", "entitlement verification unavailable"
	}
	res, err := r.opts.Entitlements.Verify(raw)
	if err != nil {
		return "", http.StatusForbidden, "ENTITLEMENT_INVALID", err.Error()
	}
	if !res.Claims.HasFeature(entitlement.FeatureZeroConfigRelay) {
		return "", http.StatusForbidden, "RELAY_FEATURE_DENIED", "entitlement does not grant zero_config_relay"
	}
	return res.Claims.Sub, 0, "", ""
}

func (r *Relay) handleHostControl(w http.ResponseWriter, req *http.Request) {
	ownerUserID, status, code, msg := r.authorizeHostConnection(req)
	if status != 0 {
		httpx.WriteError(w, status, code, msg)
		return
	}
	conn, err := r.upgrader.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(MaxControlBytes)

	relayPriv, relayPub, err := GenerateEphemeralX25519()
	if err != nil {
		sendCloseFrame(conn, CloseProtocol, "keygen_failed")
		return
	}
	nonce := make([]byte, 32)
	if _, err := rand.Read(nonce); err != nil {
		sendCloseFrame(conn, CloseProtocol, "nonce_failed")
		return
	}

	endpoint := CanonicalHostEndpoint(req, r.opts.PublicHost, r.opts.TrustProxyHeaders)
	sig := r.opts.Identity.SignChallenge(relayPub, nonce, endpoint)

	_ = conn.SetWriteDeadline(time.Now().Add(r.opts.WriteTimeout))
	if err := conn.WriteJSON(controlMessage{
		Type:             "challenge",
		RelayKey:         base64.RawURLEncoding.EncodeToString(relayPub),
		Nonce:            base64.RawURLEncoding.EncodeToString(nonce),
		RelayIdentityKey: r.opts.Identity.PublicKeyBase64(),
		ChallengeSig:     base64.RawURLEncoding.EncodeToString(sig),
	}); err != nil {
		return
	}

	_ = conn.SetReadDeadline(time.Now().Add(r.opts.HandshakeTimeout))
	var hello controlMessage
	if err := conn.ReadJSON(&hello); err != nil || hello.Type != "hello" {
		_ = conn.WriteJSON(controlMessage{Type: "error", Code: "invalid_hello"})
		sendCloseFrame(conn, CloseProtocol, "invalid_hello")
		return
	}
	hostPub, err1 := base64.RawURLEncoding.DecodeString(hello.HostKey)
	proof, err2 := base64.RawURLEncoding.DecodeString(hello.Proof)
	if err1 != nil || err2 != nil || len(hostPub) != 32 || !VerifyHostProof(relayPriv, hostPub, nonce, proof) {
		_ = conn.WriteJSON(controlMessage{Type: "error", Code: "invalid_proof"})
		sendCloseFrame(conn, CloseRefused, "invalid_proof")
		return
	}

	hostID := HostIDFromPublicKey(hostPub)
	_, persistedOwner, persistedRevoked, lookupErr := r.lookupHostRecord(req.Context(), hostID)
	if lookupErr != nil {
		_ = conn.WriteJSON(controlMessage{Type: "error", Code: "host_lookup_failed"})
		sendCloseFrame(conn, CloseRefused, "host_lookup_failed")
		return
	}
	if persistedRevoked {
		_ = conn.WriteJSON(controlMessage{Type: "error", Code: "host_revoked"})
		sendCloseFrame(conn, CloseRefused, "host_revoked")
		return
	}

	session := newHostSession(hostID, ownerUserID, conn, hello.Spares)

	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		sendCloseFrame(conn, CloseRefused, "relay_shutting_down")
		return
	}
	if _, revoked := r.revokedHosts[hostID]; revoked {
		r.mu.Unlock()
		_ = conn.WriteJSON(controlMessage{Type: "error", Code: "host_revoked"})
		sendCloseFrame(conn, CloseRefused, "host_revoked")
		return
	}
	existingOwner := r.hostOwners[hostID]
	if existingOwner == "" {
		existingOwner = persistedOwner
	}
	if existingOwner != "" && ownerUserID != "" && existingOwner != ownerUserID {
		r.mu.Unlock()
		_ = conn.WriteJSON(controlMessage{Type: "error", Code: "host_owner_mismatch"})
		sendCloseFrame(conn, CloseRefused, "host_owner_mismatch")
		return
	}
	effectiveOwner := existingOwner
	if effectiveOwner == "" {
		effectiveOwner = ownerUserID
	}
	session.ownerUserID = effectiveOwner
	if effectiveOwner != "" {
		r.hostOwners[hostID] = effectiveOwner
	} else if _, seen := r.hostOwners[hostID]; !seen {
		r.hostOwners[hostID] = ""
	}
	prev := r.hosts[hostID]
	r.hosts[hostID] = session
	r.mu.Unlock()
	if err := r.persistHostRegistration(req.Context(), hostID, effectiveOwner); err != nil {
		r.mu.Lock()
		if r.hosts[hostID] == session {
			delete(r.hosts, hostID)
		}
		r.mu.Unlock()
		_ = conn.WriteJSON(controlMessage{Type: "error", Code: "host_persist_failed"})
		sendCloseFrame(conn, CloseRefused, "host_persist_failed")
		return
	}
	if prev != nil {
		prev.closeControlOnly()
	}

	defer func() {
		r.mu.Lock()
		if r.hosts[hostID] == session {
			delete(r.hosts, hostID)
		}
		for connID, p := range r.pending {
			if p.host == session {
				delete(r.pending, connID)
				if p.deliver != nil {
					close(p.deliver)
				}
			}
		}
		r.mu.Unlock()
		session.closeControlOnly()
	}()

	if err := session.sendJSON(controlMessage{Type: "ready"}, r.opts.WriteTimeout); err != nil {
		return
	}
	if session.spares {
		r.requestSpare(session)
	}

	refreshDeadline := func() {
		_ = conn.SetReadDeadline(time.Now().Add(r.opts.SilenceTimeout))
	}
	refreshDeadline()
	conn.SetPongHandler(func(string) error {
		refreshDeadline()
		return nil
	})
	conn.SetPingHandler(func(data string) error {
		refreshDeadline()
		session.writeMu.Lock()
		defer session.writeMu.Unlock()
		return conn.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(r.opts.WriteTimeout))
	})

	stopPing := make(chan struct{})
	pingDone := make(chan struct{})
	go func() {
		defer close(pingDone)
		ticker := time.NewTicker(r.opts.PingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-stopPing:
				return
			case <-session.closedCh:
				return
			case <-ticker.C:
				if err := session.sendPing(r.opts.WriteTimeout); err != nil {
					_ = conn.Close()
					return
				}
			}
		}
	}()
	defer func() {
		close(stopPing)
		<-pingDone
	}()

	for {
		var msg controlMessage
		if err := conn.ReadJSON(&msg); err != nil {
			return
		}
		refreshDeadline()
		if msg.Type == "revoke" {
			r.RevokeHost(hostID)
			return
		}
	}
}

func (r *Relay) handleHostData(w http.ResponseWriter, req *http.Request) {
	connID := strings.TrimSpace(req.PathValue("conn"))
	ticket := strings.TrimSpace(req.URL.Query().Get("ticket"))
	if connID == "" || ticket == "" {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_TICKET", "conn and ticket are required")
		return
	}

	r.mu.Lock()
	pending, ok := r.pending[connID]
	if !ok || subtle.ConstantTimeCompare([]byte(pending.ticket), []byte(ticket)) != 1 {
		r.mu.Unlock()
		httpx.WriteError(w, http.StatusForbidden, "INVALID_TICKET", "invalid or expired data socket ticket")
		return
	}
	if !pending.deadline.IsZero() && time.Now().After(pending.deadline) {
		delete(r.pending, connID)
		r.mu.Unlock()
		httpx.WriteError(w, http.StatusGone, "TICKET_EXPIRED", "data socket ticket expired")
		return
	}
	delete(r.pending, connID)
	r.mu.Unlock()

	conn, err := r.upgrader.Upgrade(w, req, nil)
	if err != nil {
		if pending.deliver != nil {
			close(pending.deliver)
		}
		return
	}
	conn.SetReadLimit(MaxFrameBytes)

	switch pending.kind {
	case pendingSpare:
		pending.host.parkSpare(conn, r.opts.PingInterval, r.opts.WriteTimeout)
	case pendingOpen:
		select {
		case pending.deliver <- conn:
		default:
			sendCloseFrame(conn, CloseNormal, "caller_gone")
			_ = conn.Close()
		}
	}
}

func (r *Relay) isHostOwnedByCaller(ctx context.Context, callerUserID, hostID string) bool {
	if callerUserID == "" {
		return false
	}
	if r.opts.PeerHostOwnerChecker != nil && r.opts.PeerHostOwnerChecker(ctx, callerUserID, hostID) {
		return true
	}
	r.mu.RLock()
	owner := r.hostOwners[hostID]
	if owner == "" {
		if session := r.hosts[hostID]; session != nil {
			owner = session.ownerUserID
		}
	}
	r.mu.RUnlock()
	if owner != "" {
		return owner == callerUserID
	}
	_, persistedOwner, _, err := r.lookupHostRecord(ctx, hostID)
	return err == nil && persistedOwner != "" && persistedOwner == callerUserID
}

func (r *Relay) handleConnect(w http.ResponseWriter, req *http.Request) {
	hostID := strings.TrimSpace(req.PathValue("host_id"))
	if !isValidHostID(hostID) {
		httpx.WriteError(w, http.StatusBadRequest, "INVALID_HOST_ID", "host_id must be 32 lowercase hex characters")
		return
	}
	callerUserID, status, code, msg := r.authorizeHostConnection(req)
	if status != 0 {
		httpx.WriteError(w, status, code, msg)
		return
	}
	if r.opts.PeerBlockChecker != nil {
		rawPeerHost := req.Header.Get(PeerHostHeader)
		peerHostID := strings.ToLower(strings.TrimSpace(rawPeerHost))
		if peerHostID != "" {
			if !isValidHostID(peerHostID) {
				httpx.WriteError(w, http.StatusBadRequest, "INVALID_PEER_HOST_ID", "X-Peer-Host-Id must be 32 lowercase hex characters")
				return
			}
			if r.opts.PeerBlockChecker(req.Context(), hostID, peerHostID) {
				httpx.WriteError(w, http.StatusForbidden, "PEER_REVOKED", "peer relationship has been revoked by host")
				return
			}
			// Never trust an unauthenticated or spoofed X-Peer-Host-Id header.
			if r.opts.PeerHostOwnerChecker != nil {
				if callerUserID == "" || !r.opts.PeerHostOwnerChecker(req.Context(), callerUserID, peerHostID) {
					httpx.WriteError(w, http.StatusForbidden, "PEER_HOST_FORBIDDEN", "caller does not own the supplied X-Peer-Host-Id")
					return
				}
			}
		} else if !r.isHostOwnedByCaller(req.Context(), callerUserID, hostID) {
			if callerUserID != "" && r.opts.PeerUserHostsLookup != nil {
				callerHosts, lookupErr := r.opts.PeerUserHostsLookup(req.Context(), callerUserID)
				if lookupErr != nil {
					httpx.WriteError(w, http.StatusForbidden, "PEER_CHECK_FAILED", "could not verify caller peer identity")
					return
				}
				for _, ownedPeerHost := range callerHosts {
					if r.opts.PeerBlockChecker(req.Context(), hostID, ownedPeerHost) {
						httpx.WriteError(w, http.StatusForbidden, "PEER_REVOKED", "peer relationship has been revoked by host")
						return
					}
				}
			}
			if r.opts.PeerBlockChecker(req.Context(), hostID, "") {
				httpx.WriteError(w, http.StatusForbidden, "PEER_REVOKED", "verified non-revoked peer identity is required for this host")
				return
			}
		}
	}

	phoneConn, err := r.upgrader.Upgrade(w, req, nil)
	if err != nil {
		return
	}
	phoneConn.SetReadLimit(MaxFrameBytes)

	r.mu.RLock()
	host := r.hosts[hostID]
	r.mu.RUnlock()
	if host == nil {
		sendCloseFrame(phoneConn, CloseHostOffline, "host_offline")
		_ = phoneConn.Close()
		return
	}

	var hostConn *websocket.Conn
	if spare := host.claimSpare(); spare != nil {
		hostConn = spare
		if host.spares {
			go r.requestSpare(host)
		}
	} else {
		var closeCode int
		var closeReason string
		hostConn, closeCode, closeReason = r.openDataSocket(req.Context(), host)
		if hostConn == nil {
			sendCloseFrame(phoneConn, closeCode, closeReason)
			_ = phoneConn.Close()
			return
		}
	}

	r.splice(host, phoneConn, hostConn)
}

func (r *Relay) requestSpare(host *hostSession) {
	connID, ticket, err := randomConnTicket()
	if err != nil {
		return
	}
	r.mu.Lock()
	if r.closed || r.hosts[host.hostID] != host {
		r.mu.Unlock()
		return
	}
	r.pending[connID] = &pendingDataSocket{
		hostID:   host.hostID,
		host:     host,
		ticket:   ticket,
		kind:     pendingSpare,
		deadline: time.Now().Add(r.opts.DataDialTimeout),
	}
	r.mu.Unlock()

	if err := host.sendJSON(controlMessage{
		Type:   "spare",
		Conn:   connID,
		Ticket: ticket,
	}, r.opts.WriteTimeout); err != nil {
		r.mu.Lock()
		delete(r.pending, connID)
		r.mu.Unlock()
	}
}

func (r *Relay) openDataSocket(ctx context.Context, host *hostSession) (*websocket.Conn, int, string) {
	connID, ticket, err := randomConnTicket()
	if err != nil {
		return nil, CloseProtocol, "ticket_error"
	}
	deliver := make(chan *websocket.Conn, 1)
	r.mu.Lock()
	if r.closed || r.hosts[host.hostID] != host {
		r.mu.Unlock()
		return nil, CloseHostOffline, "host_offline"
	}
	r.pending[connID] = &pendingDataSocket{
		hostID:   host.hostID,
		host:     host,
		ticket:   ticket,
		kind:     pendingOpen,
		deliver:  deliver,
		deadline: time.Now().Add(r.opts.DataDialTimeout),
	}
	r.mu.Unlock()

	cleanup := func() {
		r.mu.Lock()
		delete(r.pending, connID)
		r.mu.Unlock()
	}

	if err := host.sendJSON(controlMessage{
		Type:   "open",
		Conn:   connID,
		Ticket: ticket,
	}, r.opts.WriteTimeout); err != nil {
		cleanup()
		return nil, CloseHostOffline, "host_offline"
	}

	timer := time.NewTimer(r.opts.DataDialTimeout)
	defer timer.Stop()

	select {
	case conn, ok := <-deliver:
		if !ok || conn == nil {
			select {
			case <-host.revokedCh:
				return nil, CloseRefused, "host_revoked"
			default:
				return nil, CloseHostOffline, "host_offline"
			}
		}
		return conn, 0, ""
	case <-host.revokedCh:
		cleanup()
		return nil, CloseRefused, "host_revoked"
	case <-host.closedCh:
		cleanup()
		return nil, CloseHostOffline, "host_offline"
	case <-timer.C:
		cleanup()
		return nil, CloseHostSilent, "host_silent"
	case <-ctx.Done():
		cleanup()
		return nil, CloseNormal, "client_canceled"
	}
}

func (r *Relay) splice(host *hostSession, phoneConn, hostConn *websocket.Conn) {
	sp := &activeSplice{
		phoneConn: phoneConn,
		hostConn:  hostConn,
	}
	ok, rateLimited := host.registerSplice(sp, r.opts.MaxSplicesPerHost)
	if !ok {
		if rateLimited {
			sp.terminate(CloseRateLimited, "too_many_connections")
		} else {
			sp.terminate(CloseRefused, "host_revoked")
		}
		return
	}
	defer host.unregisterSplice(sp)

	phoneConn.SetReadLimit(MaxFrameBytes)
	hostConn.SetReadLimit(MaxFrameBytes)

	var wg sync.WaitGroup
	wg.Add(2)
	forward := func(src, dst *websocket.Conn) {
		defer wg.Done()
		for {
			msgType, payload, err := src.ReadMessage()
			if err != nil {
				code, reason := classifyReadError(err)
				sp.terminate(code, reason)
				return
			}
			if msgType != websocket.BinaryMessage {
				sp.terminate(CloseProtocol, "binary_frames_only")
				return
			}
			if len(payload) > MaxFrameBytes {
				sp.terminate(CloseTooLarge, "frame_too_large")
				return
			}
			_ = dst.SetWriteDeadline(time.Now().Add(r.opts.WriteTimeout))
			if err := dst.WriteMessage(websocket.BinaryMessage, payload); err != nil {
				sp.terminate(CloseNormal, "")
				return
			}
		}
	}
	go forward(phoneConn, hostConn)
	go forward(hostConn, phoneConn)
	wg.Wait()
	sp.terminate(CloseNormal, "")
}

func classifyReadError(err error) (int, string) {
	if errors.Is(err, websocket.ErrReadLimit) {
		return CloseTooLarge, "frame_too_large"
	}
	var closeErr *websocket.CloseError
	if errors.As(err, &closeErr) {
		if closeErr.Code >= 1000 && closeErr.Code != websocket.CloseNoStatusReceived && closeErr.Code != websocket.CloseAbnormalClosure {
			return closeErr.Code, closeErr.Text
		}
	}
	return CloseNormal, ""
}

func sendCloseFrame(conn *websocket.Conn, code int, reason string) {
	if conn == nil {
		return
	}
	_ = conn.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(code, reason),
		time.Now().Add(500*time.Millisecond),
	)
}

func randomConnTicket() (connID, ticket string, err error) {
	cBuf := make([]byte, 12)
	tBuf := make([]byte, 24)
	if _, err = rand.Read(cBuf); err != nil {
		return "", "", err
	}
	if _, err = rand.Read(tBuf); err != nil {
		return "", "", err
	}
	return hex.EncodeToString(cBuf), base64.RawURLEncoding.EncodeToString(tBuf), nil
}
