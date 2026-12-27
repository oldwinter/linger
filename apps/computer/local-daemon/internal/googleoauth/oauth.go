package googleoauth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const maxOAuthExpiresInSeconds int64 = 365 * 24 * 3600

// ConnectOptions configures a loopback PKCE OAuth 2.0 session.
type ConnectOptions struct {
	ClientID     string
	ClientSecret string
	Scopes       []string
	StateTTL     time.Duration
}

// StatusReport is the secret-free local status view returned by Manager.Status.
type StatusReport struct {
	AuthMode               string     `json:"auth_mode"`
	Configured             bool       `json:"configured"`
	Connected              bool       `json:"connected"`
	ClientIDMasked         string     `json:"client_id_masked,omitempty"`
	ClientSecretConfigured bool       `json:"client_secret_configured"`
	AccountEmail           string     `json:"account_email,omitempty"`
	Scopes                 []string   `json:"scopes"`
	Services               []string   `json:"services"`
	HasRefreshToken        bool       `json:"has_refresh_token"`
	TokenExpiresAt         *time.Time `json:"token_expires_at,omitempty"`
	TokenHealthy           bool       `json:"token_healthy"`
	NeedsReauth            bool       `json:"needs_reauth"`
	StorageBackend         string     `json:"storage_backend"`
}

// DisconnectResult reports the outcome of Manager.Disconnect.
type DisconnectResult struct {
	Disconnected  bool   `json:"disconnected"`
	RemoteRevoked bool   `json:"remote_revoked"`
	RevokeWarning string `json:"revoke_warning,omitempty"`
}

// ManagerOption customizes Manager construction.
type ManagerOption func(*Manager)

// WithEndpoints sets the OAuth and API endpoints. Non-official URLs are
// rejected unless constructed via TestEndpoints.
func WithEndpoints(ep Endpoints) ManagerOption {
	return func(m *Manager) {
		m.endpoints = ep
	}
}

// WithHTTPClient sets the underlying HTTP client transport/timeout. Redirects
// remain disabled regardless of the supplied client configuration.
func WithHTTPClient(client *http.Client) ManagerOption {
	return func(m *Manager) {
		if client != nil {
			m.httpClient = newSecureHTTPClient(client.Timeout, client)
		}
	}
}

// WithClock overrides time.Now for deterministic unit tests.
func WithClock(now func() time.Time) ManagerOption {
	return func(m *Manager) {
		if now != nil {
			m.now = now
		}
	}
}

// WithRefreshSkew sets how early before expiry AccessToken triggers a refresh.
func WithRefreshSkew(skew time.Duration) ManagerOption {
	return func(m *Manager) {
		if skew > 0 {
			m.refreshSkew = skew
		}
	}
}

// Manager coordinates local Direct Google OAuth credential storage, loopback
// PKCE authorization, deduplicated token refresh rotation, and revocation.
type Manager struct {
	store         Store
	endpoints     Endpoints
	httpClient    *http.Client
	now           func() time.Time
	refreshSkew   time.Duration
	tokenLockOnce sync.Once
	tokenLock     chan struct{}
}

// NewManager creates a validated Direct Google OAuth manager backed by store.
func NewManager(store Store, opts ...ManagerOption) (*Manager, error) {
	if store == nil {
		return nil, fmt.Errorf("%w: credential store is required", ErrInvalidInput)
	}
	m := &Manager{
		store:       store,
		endpoints:   DefaultEndpoints(),
		httpClient:  newSecureHTTPClient(defaultHTTPTimeout, nil),
		now:         time.Now,
		refreshSkew: defaultRefreshSkew,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(m)
		}
	}
	if err := m.endpoints.validate(); err != nil {
		return nil, err
	}
	return m, nil
}

// Endpoints returns the active validated endpoints.
func (m *Manager) Endpoints() Endpoints {
	return m.endpoints
}

// SaveClientCredentials validates and stores BYO Google OAuth client
// credentials and selected scopes. Passing an empty clientSecret preserves any
// already-stored secret.
func (m *Manager) SaveClientCredentials(ctx context.Context, clientID, clientSecret string, scopes []string) (StatusReport, error) {
	if err := m.acquireTokenLock(ctx); err != nil {
		return StatusReport{}, err
	}
	defer m.releaseTokenLock()

	clientID = strings.TrimSpace(clientID)
	clientSecret = strings.TrimSpace(clientSecret)
	if err := validateClientID(clientID); err != nil {
		return StatusReport{}, err
	}
	if err := validateClientSecret(clientSecret); err != nil {
		return StatusReport{}, err
	}
	if len(scopes) == 0 {
		scopes = DefaultScopes()
	}
	normalized, err := NormalizeScopes(scopes)
	if err != nil {
		return StatusReport{}, err
	}

	existing, found, err := m.store.Load(ctx)
	if err != nil {
		return StatusReport{}, err
	}
	if !found {
		existing = Record{Version: recordVersion}
	}
	sameClient := found && sameOAuthClient(existing.Credentials.ClientID, clientID)
	if clientSecret == "" && sameClient {
		clientSecret = existing.Credentials.ClientSecret
	}
	accountEmail := ""
	if sameClient {
		accountEmail = existing.Credentials.AccountEmail
	} else {
		existing.Token = TokenSet{}
	}
	existing.Credentials = Credentials{
		ClientID:     clientID,
		ClientSecret: clientSecret,
		Scopes:       ScopeKeys(normalized),
		AccountEmail: accountEmail,
		UpdatedAt:    m.now().UTC(),
	}
	if err := m.store.Save(ctx, existing); err != nil {
		return StatusReport{}, err
	}
	return m.buildStatus(existing, true), nil
}

// LoopbackSession represents one active ephemeral loopback OAuth 2.0 callback
// listener waiting for Google's redirect with authorization code and state.
type LoopbackSession struct {
	AuthorizeURL string
	RedirectURI  string
	State        string
	Scopes       []string

	manager      *Manager
	clientID     string
	clientSecret string
	pkce         PKCEPair
	stateNonce   *StateNonce
	listener     net.Listener
	server       *http.Server
	resultCh     chan callbackResult
	closedCh     chan struct{}
	deliverOnce  sync.Once
	closeOnce    sync.Once
}

type callbackResult struct {
	code string
	err  error
}

// StartLoopbackSession prepares an RFC 7636 S256 PKCE + single-use state
// authorization URL backed by an ephemeral 127.0.0.1 loopback listener.
func (m *Manager) StartLoopbackSession(ctx context.Context, opts ConnectOptions) (*LoopbackSession, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var (
		existing Record
		found    bool
	)
	if err := m.withTokenLock(ctx, func() error {
		var loadErr error
		existing, found, loadErr = m.store.Load(ctx)
		return loadErr
	}); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	clientID := strings.TrimSpace(opts.ClientID)
	if clientID == "" && found {
		clientID = strings.TrimSpace(existing.Credentials.ClientID)
	}
	if err := validateClientID(clientID); err != nil {
		return nil, err
	}
	clientSecret := strings.TrimSpace(opts.ClientSecret)
	if clientSecret == "" && found && sameOAuthClient(existing.Credentials.ClientID, clientID) {
		clientSecret = strings.TrimSpace(existing.Credentials.ClientSecret)
	}
	if err := validateClientSecret(clientSecret); err != nil {
		return nil, err
	}
	rawScopes := opts.Scopes
	if len(rawScopes) == 0 && found && len(existing.Credentials.Scopes) > 0 {
		rawScopes = existing.Credentials.Scopes
	}
	if len(rawScopes) == 0 {
		rawScopes = DefaultScopes()
	}
	normalized, err := NormalizeScopes(rawScopes)
	if err != nil {
		return nil, err
	}

	pkce, err := GeneratePKCE()
	if err != nil {
		return nil, err
	}
	stateTTL := opts.StateTTL
	if stateTTL <= 0 {
		stateTTL = defaultStateTTL
	}
	stateNonce, err := NewStateNonce(stateTTL, m.now)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("bind loopback OAuth callback listener: %w", err)
	}
	if err := ctx.Err(); err != nil {
		_ = listener.Close()
		return nil, err
	}
	tcpAddr, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		_ = listener.Close()
		return nil, errors.New("loopback listener did not bind a TCP port")
	}
	redirectURI := fmt.Sprintf("http://127.0.0.1:%d/oauth2/callback", tcpAddr.Port)

	authURL, err := url.Parse(m.endpoints.AuthURL)
	if err != nil {
		_ = listener.Close()
		return nil, fmt.Errorf("parse Google authorization URL: %w", err)
	}
	q := authURL.Query()
	q.Set("client_id", clientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("response_type", "code")
	q.Set("scope", strings.Join(ScopeURIs(normalized), " "))
	q.Set("state", stateNonce.Value())
	q.Set("code_challenge", pkce.CodeChallenge)
	q.Set("code_challenge_method", pkce.Method)
	q.Set("access_type", "offline")
	q.Set("prompt", "consent")
	authURL.RawQuery = q.Encode()

	session := &LoopbackSession{
		AuthorizeURL: authURL.String(),
		RedirectURI:  redirectURI,
		State:        stateNonce.Value(),
		Scopes:       ScopeKeys(normalized),
		manager:      m,
		clientID:     clientID,
		clientSecret: clientSecret,
		pkce:         pkce,
		stateNonce:   stateNonce,
		listener:     listener,
		resultCh:     make(chan callbackResult, 1),
		closedCh:     make(chan struct{}),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/oauth2/callback", session.handleCallback)
	session.server = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
	}
	if err := ctx.Err(); err != nil {
		_ = listener.Close()
		return nil, err
	}
	go func() {
		if serveErr := session.server.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			session.deliver(callbackResult{err: serveErr})
		}
	}()
	go func() {
		timer := time.NewTimer(stateTTL)
		defer timer.Stop()
		select {
		case <-timer.C:
			session.deliver(callbackResult{err: ErrStateExpired})
			_ = session.Close()
		case <-session.closedCh:
		}
	}()
	return session, nil
}

func (s *LoopbackSession) handleCallback(w http.ResponseWriter, r *http.Request) {
	setLoopbackSecurityHeaders(w)
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		_, _ = io.WriteString(w, "Method not allowed")
		return
	}
	query := r.URL.Query()
	if err := s.stateNonce.Consume(query.Get("state")); err != nil {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, callbackErrorHTML("Authorization state was invalid or expired. Return to LingerX and try again."))
		if errors.Is(err, ErrStateExpired) {
			s.deliver(callbackResult{err: ErrStateExpired})
		}
		return
	}
	if errCode := sanitizeErrorCode(query.Get("error")); errCode != "" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, callbackErrorHTML("Google authorization was cancelled or denied. You may close this window."))
		s.deliver(callbackResult{err: &APIError{
			Service:    "oauth2",
			StatusCode: http.StatusBadRequest,
			Code:       errCode,
			Message:    truncateErrorText(query.Get("error_description")),
		}})
		return
	}
	code := strings.TrimSpace(query.Get("code"))
	if code == "" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, callbackErrorHTML("Missing authorization code from Google. Return to LingerX and try again."))
		s.deliver(callbackResult{err: fmt.Errorf("%w: missing authorization code in callback", ErrInvalidInput)})
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, callbackSuccessHTML())
	s.deliver(callbackResult{code: code})
}

func (s *LoopbackSession) deliver(res callbackResult) {
	s.deliverOnce.Do(func() {
		s.resultCh <- res
	})
}

// Close shuts down the ephemeral loopback HTTP listener.
func (s *LoopbackSession) Close() error {
	var shutdownErr error
	s.closeOnce.Do(func() {
		close(s.closedCh)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		shutdownErr = s.server.Shutdown(ctx)
		if shutdownErr != nil {
			_ = s.server.Close()
		}
	})
	return shutdownErr
}

// Wait blocks until Google invokes the loopback callback, StateTTL expires,
// Close is called, or ctx expires, then exchanges the authorization code with
// the PKCE verifier and stores the encrypted credentials and tokens on disk.
func (s *LoopbackSession) Wait(ctx context.Context) (StatusReport, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	defer s.Close()

	var result callbackResult
	select {
	case result = <-s.resultCh:
	case <-s.closedCh:
		select {
		case result = <-s.resultCh:
		default:
			return StatusReport{}, fmt.Errorf("loopback OAuth session closed: %w", context.Canceled)
		}
	case <-ctx.Done():
		return StatusReport{}, ctx.Err()
	}
	if result.err != nil {
		return StatusReport{}, result.err
	}
	return s.manager.exchangeAndSave(ctx, s.clientID, s.clientSecret, result.code, s.pkce.CodeVerifier, s.RedirectURI, s.Scopes)
}

func (m *Manager) exchangeAndSave(ctx context.Context, clientID, clientSecret, code, codeVerifier, redirectURI string, requestedScopes []string) (StatusReport, error) {
	form := url.Values{
		"grant_type":    {"authorization_code"},
		"client_id":     {clientID},
		"code":          {code},
		"code_verifier": {codeVerifier},
		"redirect_uri":  {redirectURI},
	}
	if clientSecret != "" {
		form.Set("client_secret", clientSecret)
	}
	token, err := m.requestToken(ctx, form)
	if err != nil {
		return StatusReport{}, err
	}
	if len(token.Scopes) == 0 {
		token.Scopes = requestedScopes
	}
	var existing Record
	if err := m.withTokenLock(ctx, func() error {
		loaded, found, loadErr := m.store.Load(ctx)
		if loadErr != nil {
			return loadErr
		}
		if !found {
			loaded = Record{Version: recordVersion}
		}
		sameClient := found && sameOAuthClient(loaded.Credentials.ClientID, clientID)
		if token.RefreshToken == "" && sameClient && loaded.Token.RefreshToken != "" {
			token.RefreshToken = loaded.Token.RefreshToken
		}
		accountEmail := ""
		if sameClient {
			accountEmail = loaded.Credentials.AccountEmail
		}
		now := m.now().UTC()
		loaded.Credentials = Credentials{
			ClientID:     clientID,
			ClientSecret: clientSecret,
			Scopes:       token.Scopes,
			AccountEmail: accountEmail,
			UpdatedAt:    now,
		}
		token.UpdatedAt = now
		loaded.Token = token
		if err := m.store.Save(ctx, loaded); err != nil {
			return err
		}
		existing = loaded
		return nil
	}); err != nil {
		return StatusReport{}, err
	}

	// Best-effort account email lookup when Gmail read scope was granted.
	if hasScope(token.Scopes, ScopeGmailReadonly) {
		if profile, profErr := NewGmailClient(m).GetProfile(ctx); profErr == nil && strings.TrimSpace(profile.EmailAddress) != "" {
			_ = m.withTokenLock(ctx, func() error {
				updated, ok, err := m.store.Load(ctx)
				if err != nil || !ok {
					return err
				}
				// Re-verify the stored client and token session still match
				// this exchange so a concurrent ClientID switch or re-auth is
				// never polluted with a stale AccountEmail.
				if !sameOAuthClient(updated.Credentials.ClientID, clientID) ||
					updated.Token.AccessToken != token.AccessToken ||
					updated.Token.RefreshToken != token.RefreshToken ||
					!updated.Token.UpdatedAt.Equal(token.UpdatedAt) {
					return nil
				}
				updated.Credentials.AccountEmail = strings.TrimSpace(profile.EmailAddress)
				updated.Credentials.UpdatedAt = m.now().UTC()
				if err := m.store.Save(ctx, updated); err == nil {
					existing = updated
				}
				return nil
			})
		}
	}
	return m.buildStatus(existing, true), nil
}

// AccessToken returns a valid Google OAuth 2.0 bearer token. If the stored
// access token is expired or within the refresh skew window, AccessToken
// performs a mutex-deduplicated refresh-token exchange and persists any rotated
// refresh token atomically.
func (m *Manager) AccessToken(ctx context.Context) (string, error) {
	return m.accessToken(ctx, "")
}

// ForceRefresh refreshes the stored token if the currently stored access token
// still equals failedToken, preventing redundant refreshes across concurrent
// 401 retries.
func (m *Manager) ForceRefresh(ctx context.Context, failedToken string) (string, error) {
	return m.accessToken(ctx, failedToken)
}

func (m *Manager) accessToken(ctx context.Context, forceIfEquals string) (string, error) {
	if err := m.acquireTokenLock(ctx); err != nil {
		return "", err
	}
	defer m.releaseTokenLock()

	record, found, err := m.store.Load(ctx)
	if err != nil {
		return "", err
	}
	if !found || strings.TrimSpace(record.Credentials.ClientID) == "" {
		return "", ErrNotConfigured
	}
	now := m.now()
	needsRefresh := record.Token.AccessToken == "" ||
		(!record.Token.ExpiresAt.IsZero() && now.Add(m.refreshSkew).After(record.Token.ExpiresAt)) ||
		(forceIfEquals != "" && record.Token.AccessToken == forceIfEquals)
	if !needsRefresh {
		return record.Token.AccessToken, nil
	}
	if strings.TrimSpace(record.Token.RefreshToken) == "" {
		return "", ErrNotConnected
	}

	form := url.Values{
		"grant_type":    {"refresh_token"},
		"client_id":     {record.Credentials.ClientID},
		"refresh_token": {record.Token.RefreshToken},
	}
	if record.Credentials.ClientSecret != "" {
		form.Set("client_secret", record.Credentials.ClientSecret)
	}
	refreshed, err := m.requestToken(ctx, form)
	if err != nil {
		return "", err
	}
	// Preserve existing refresh token unless Google issued a rotated one.
	if refreshed.RefreshToken == "" {
		refreshed.RefreshToken = record.Token.RefreshToken
	}
	if len(refreshed.Scopes) == 0 {
		refreshed.Scopes = record.Token.Scopes
	}
	if len(refreshed.Scopes) == 0 {
		refreshed.Scopes = record.Credentials.Scopes
	}
	refreshed.UpdatedAt = m.now().UTC()
	record.Token = refreshed
	if err := m.store.Save(ctx, record); err != nil {
		return "", err
	}
	return refreshed.AccessToken, nil
}

func (m *Manager) requestToken(ctx context.Context, form url.Values) (TokenSet, error) {
	if err := validateEndpointURL(m.endpoints.TokenURL, m.endpoints.allowLoopbackTest); err != nil {
		return TokenSet{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.endpoints.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return TokenSet{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := m.httpClient.Do(req)
	if err != nil {
		return TokenSet{}, fmt.Errorf("contact Google token endpoint: %w", unwrapURLError(err))
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errBody, readErr := readBoundedErrorBody(resp.Body)
		if readErr != nil {
			return TokenSet{}, readErr
		}
		apiErr := parseGoogleAPIError("oauth2", resp.StatusCode, errBody)
		if apiErr.Code == "invalid_grant" {
			return TokenSet{}, errors.Join(ErrTokenRevoked, apiErr)
		}
		return TokenSet{}, apiErr
	}
	body, err := readBoundedBody(resp.Body, defaultMaxJSONBytes)
	if err != nil {
		return TokenSet{}, err
	}
	var payload struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		TokenType    string `json:"token_type"`
		Scope        string `json:"scope"`
		ExpiresIn    int64  `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return TokenSet{}, fmt.Errorf("decode Google token response: %w", err)
	}
	accessToken := strings.TrimSpace(payload.AccessToken)
	if accessToken == "" {
		return TokenSet{}, errors.New("Google token endpoint returned an empty access token")
	}
	if strings.ContainsAny(accessToken, "\r\n\x00") {
		return TokenSet{}, errors.New("Google token endpoint returned an invalid access token")
	}
	refreshToken := strings.TrimSpace(payload.RefreshToken)
	if strings.ContainsAny(refreshToken, "\r\n\x00") {
		return TokenSet{}, errors.New("Google token endpoint returned an invalid refresh token")
	}
	tokenType := strings.TrimSpace(payload.TokenType)
	if tokenType == "" {
		tokenType = "Bearer"
	} else if strings.ContainsAny(tokenType, "\r\n\x00") {
		return TokenSet{}, errors.New("Google token endpoint returned an invalid token type")
	}
	var expiresAt time.Time
	if payload.ExpiresIn > 0 {
		clamped := min(payload.ExpiresIn, maxOAuthExpiresInSeconds)
		expiresAt = m.now().UTC().Add(time.Duration(clamped) * time.Second)
	}
	return TokenSet{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		TokenType:    tokenType,
		Scopes:       ParseGrantedScopes(payload.Scope),
		ExpiresAt:    expiresAt,
	}, nil
}

// Disconnect optionally revokes the token with Google's revocation endpoint and
// always removes the locally persisted encrypted credentials and tokens.
func (m *Manager) Disconnect(ctx context.Context, revokeRemote bool) (DisconnectResult, error) {
	if err := m.acquireTokenLock(ctx); err != nil {
		return DisconnectResult{}, err
	}
	defer m.releaseTokenLock()

	record, found, err := m.store.Load(ctx)
	if err != nil {
		return DisconnectResult{}, err
	}
	result := DisconnectResult{Disconnected: true}
	if found && revokeRemote {
		tok := record.Token.RefreshToken
		if tok == "" {
			tok = record.Token.AccessToken
		}
		if tok != "" {
			if revokeErr := m.revokeToken(ctx, tok); revokeErr != nil {
				result.RevokeWarning = revokeErr.Error()
			} else {
				result.RemoteRevoked = true
			}
		}
	}
	if err := m.store.Delete(ctx); err != nil {
		return DisconnectResult{}, err
	}
	return result, nil
}

func (m *Manager) revokeToken(ctx context.Context, token string) error {
	if err := validateEndpointURL(m.endpoints.RevokeURL, m.endpoints.allowLoopbackTest); err != nil {
		return err
	}
	revokeCtx, cancel := context.WithTimeout(ctx, defaultRevokeTimeout)
	defer cancel()
	form := url.Values{"token": {token}}
	req, err := http.NewRequestWithContext(revokeCtx, http.MethodPost, m.endpoints.RevokeURL, strings.NewReader(form.Encode()))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("contact Google revoke endpoint: %w", unwrapURLError(err))
	}
	defer resp.Body.Close()
	body, err := readBoundedBody(resp.Body, 64*1024)
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return parseGoogleAPIError("oauth2", resp.StatusCode, body)
	}
	return nil
}

// Status returns a secret-free health and configuration report for local Direct
// Google OAuth mode.
func (m *Manager) Status(ctx context.Context) (StatusReport, error) {
	if err := m.acquireTokenLock(ctx); err != nil {
		return StatusReport{}, err
	}
	defer m.releaseTokenLock()
	record, found, err := m.store.Load(ctx)
	if err != nil {
		return StatusReport{}, err
	}
	return m.buildStatus(record, found), nil
}

func (m *Manager) buildStatus(record Record, found bool) StatusReport {
	report := StatusReport{
		AuthMode:       AuthModeDirectOAuth,
		Scopes:         []string{},
		Services:       []string{},
		StorageBackend: m.store.Backend(),
	}
	if !found {
		return report
	}
	clientID := strings.TrimSpace(record.Credentials.ClientID)
	report.Configured = clientID != ""
	report.ClientIDMasked = MaskClientID(clientID)
	report.ClientSecretConfigured = strings.TrimSpace(record.Credentials.ClientSecret) != ""
	report.AccountEmail = strings.TrimSpace(record.Credentials.AccountEmail)

	scopes := record.Token.Scopes
	if len(scopes) == 0 {
		scopes = record.Credentials.Scopes
	}
	if scopes != nil {
		report.Scopes = append([]string(nil), scopes...)
	}
	report.Services = ServicesFromScopes(report.Scopes)
	report.HasRefreshToken = strings.TrimSpace(record.Token.RefreshToken) != ""

	hasAccess := strings.TrimSpace(record.Token.AccessToken) != ""
	report.Connected = report.Configured && (hasAccess || report.HasRefreshToken)
	if !record.Token.ExpiresAt.IsZero() {
		exp := record.Token.ExpiresAt.UTC()
		report.TokenExpiresAt = &exp
		accessValid := hasAccess && m.now().Before(exp)
		report.TokenHealthy = accessValid || report.HasRefreshToken
		report.NeedsReauth = report.Connected && !report.TokenHealthy
	} else if report.Connected {
		report.TokenHealthy = hasAccess || report.HasRefreshToken
	}
	return report
}

func validateClientID(clientID string) error {
	trimmed := strings.TrimSpace(clientID)
	if trimmed == "" || len(trimmed) > 512 || strings.ContainsAny(trimmed, " \t\r\n\x00") {
		return fmt.Errorf("%w: Google OAuth client ID is invalid", ErrInvalidInput)
	}
	return nil
}

func hasScope(scopes []string, target string) bool {
	for _, s := range scopes {
		if s == target {
			return true
		}
	}
	return false
}

func readBoundedBody(r io.Reader, limit int64) ([]byte, error) {
	if limit <= 0 {
		limit = defaultMaxJSONBytes
	}
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, ErrResponseTooLarge
	}
	return data, nil
}

func callbackSuccessHTML() string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>LingerX Google OAuth</title></head><body><h1>Google account connected</h1><p>Direct Google OAuth succeeded. You can close this tab and return to LingerX.</p></body></html>`
}

func callbackErrorHTML(message string) string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>LingerX Google OAuth</title></head><body><h1>Authorization incomplete</h1><p>` + html.EscapeString(message) + `</p></body></html>`
}

// unwrapURLError strips nested *url.Error wrappers so request URLs (including
// sensitive Gmail/Calendar/Drive search query parameters) never leak into error
// messages, logs, or synced last_error telemetry.
func unwrapURLError(err error) error {
	var urlErr *url.Error
	for errors.As(err, &urlErr) && urlErr.Err != nil {
		err = urlErr.Err
	}
	return err
}
