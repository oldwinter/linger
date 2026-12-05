package directgoogle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	googleSecretValuePattern = regexp.MustCompile(`(?i)(?:\bya29\.[0-9A-Za-z._-]{12,}|\b1//[0-9A-Za-z_-]{12,}|\bGOCSPX-[0-9A-Za-z_-]{12,}|\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*|(?:access_token|refresh_token|client_secret|id_token|code_verifier)\s*[:=]\s*["']?[^\s"',;&}{]{6,})`)
)

func containsControlChar(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

// RedactSensitiveText scrubs OAuth access tokens, refresh tokens, client
// secrets, and Bearer credentials from error/telemetry strings before logging,
// persisting, or returning them to callers.
func RedactSensitiveText(raw string) string {
	return googleSecretValuePattern.ReplaceAllString(raw, "[redacted]")
}

// ComposioConnectionLister reads existing Composio-managed connections for an
// account so Direct Google OAuth status accurately reflects coexistence.
type ComposioConnectionLister interface {
	ListConnections(ctx context.Context, accountID string) ([]externalsource.Connection, error)
}

// StoredConfig is the persisted row for one (tenant_id, account_id) Direct
// Google OAuth configuration. ClientSecretCiphertext is sealed with AES-256-GCM.
type StoredConfig struct {
	TenantID               string
	AccountID              string
	AuthMode               httpapi.GoogleAuthMode
	ClientID               string
	ClientSecretCiphertext []byte
	Scopes                 []httpapi.GoogleDirectOAuthScope
	Status                 httpapi.GoogleDirectOAuthConnectionStatus
	AccountEmail           string
	TokenExpiresAt         *time.Time
	LastError              string
	UpdatedAt              time.Time
}

// TelemetryUpdate holds observed secret-free runtime token health fields
// reported by a Local Computer Daemon.
type TelemetryUpdate struct {
	Status         httpapi.GoogleDirectOAuthConnectionStatus
	AccountEmail   string
	TokenExpiresAt *time.Time
	LastError      string
	UpdatedAt      time.Time
}

// TokenHealthSnapshot is the secret-free Direct Google OAuth token status and
// expiry telemetry observed on the user's Local Computer Daemon.
type TokenHealthSnapshot struct {
	Configured      bool       `json:"configured"`
	Connected       bool       `json:"connected"`
	TokenHealthy    bool       `json:"token_healthy"`
	NeedsReauth     bool       `json:"needs_reauth"`
	HasRefreshToken bool       `json:"has_refresh_token"`
	AccountEmail    string     `json:"account_email,omitempty"`
	Scopes          []string   `json:"scopes,omitempty"`
	Services        []string   `json:"services,omitempty"`
	TokenExpiresAt  *time.Time `json:"token_expires_at,omitempty"`
	ObservedAt      *time.Time `json:"observed_at,omitempty"`
	LastError       string     `json:"last_error,omitempty"`
}

// TelemetryRepository applies observed Daemon token health updates without
// overwriting user-managed OAuth configuration (auth_mode, client_id, sealed
// client_secret, or configured scopes).
type TelemetryRepository interface {
	UpdateTelemetry(ctx context.Context, tenantID, accountID string, update TelemetryUpdate) (bool, error)
}

// Repository abstracts persistence and tenant-membership verification for
// Direct Google OAuth configuration.
type Repository interface {
	VerifyTenantMember(ctx context.Context, tenantID, accountID string) (bool, error)
	Get(ctx context.Context, tenantID, accountID string) (StoredConfig, bool, error)
	Upsert(ctx context.Context, cfg StoredConfig) (StoredConfig, error)
	Delete(ctx context.Context, tenantID, accountID string) error
}

// Service manages tenant-scoped Direct Google OAuth configuration, secret
// sealing, coexistence status alongside Composio, and optional live RPC bridge
// execution through the user's Local Computer Daemon.
type Service struct {
	repo      Repository
	box       *secretbox.Box
	composio  ComposioConnectionLister
	logger    *slog.Logger
	now       func() time.Time
	bridgeMu  sync.RWMutex
	rpcBridge *RPCBridge
}

func clientSecretAAD(tenantID, accountID string) ([]byte, error) {
	return secretbox.BuildAAD("google_direct_oauth_configs", tenantID, accountID, "client_secret")
}

// New constructs a PostgreSQL-backed Direct Google OAuth service.
func New(pool *pgxpool.Pool, box *secretbox.Box, composio ComposioConnectionLister, logger *slog.Logger) *Service {
	var repo Repository
	if pool != nil {
		repo = &pgRepository{pool: pool}
	}
	return NewWithRepository(repo, box, composio, logger)
}

// NewWithRepository constructs a Direct Google OAuth service over an explicit
// Repository (for unit testing without PostgreSQL).
func NewWithRepository(repo Repository, box *secretbox.Box, composio ComposioConnectionLister, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		repo:     repo,
		box:      box,
		composio: composio,
		logger:   logger,
		now:      time.Now,
	}
}

// SetClock overrides time.Now for deterministic token health tests.
func (s *Service) SetClock(now func() time.Time) {
	if s == nil || now == nil {
		return
	}
	s.bridgeMu.Lock()
	s.now = now
	s.bridgeMu.Unlock()
}

func (s *Service) currentTime() time.Time {
	s.bridgeMu.RLock()
	fn := s.now
	s.bridgeMu.RUnlock()
	if fn == nil {
		return time.Now()
	}
	return fn()
}

// SetRPCBridge attaches the live TeamHub -> Node Services -> Local Daemon RPC
// bridge used to execute Direct Google OAuth tool calls and sync token health.
func (s *Service) SetRPCBridge(bridge *RPCBridge) {
	if s == nil {
		return
	}
	s.bridgeMu.Lock()
	s.rpcBridge = bridge
	s.bridgeMu.Unlock()
}

// RPCBridge returns the attached live Direct Google OAuth RPC bridge, or nil
// when Node Services bridge configuration is absent.
func (s *Service) RPCBridge() *RPCBridge {
	if s == nil {
		return nil
	}
	s.bridgeMu.RLock()
	defer s.bridgeMu.RUnlock()
	return s.rpcBridge
}

// SyncTokenHealth updates observed runtime token status, account email,
// expiry, and last error for (tenantID, accountID) without overwriting user
// configuration (auth_mode, client_id, sealed client_secret, or scopes).
// Returns (false, nil) when no Direct Google OAuth configuration exists yet.
func (s *Service) SyncTokenHealth(ctx context.Context, tenantID, accountID string, snapshot TokenHealthSnapshot) (bool, error) {
	if err := s.authorize(ctx, tenantID, accountID); err != nil {
		return false, err
	}
	update := buildTelemetryUpdate(snapshot, s.currentTime().UTC())
	if tr, ok := s.repo.(TelemetryRepository); ok {
		updated, err := tr.UpdateTelemetry(ctx, tenantID, accountID, update)
		if err != nil {
			return false, err
		}
		if updated {
			s.logger.InfoContext(ctx, "direct_google.token_health_synced",
				"tenant_id", tenantID,
				"status", string(update.Status),
				"has_expiry", update.TokenExpiresAt != nil,
			)
		}
		return updated, nil
	}
	existing, found, err := s.repo.Get(ctx, tenantID, accountID)
	if err != nil || !found {
		return false, err
	}
	applyTelemetryUpdate(&existing, update)
	if _, err := s.repo.Upsert(ctx, existing); err != nil {
		return false, err
	}
	s.logger.InfoContext(ctx, "direct_google.token_health_synced",
		"tenant_id", tenantID,
		"status", string(update.Status),
		"has_expiry", update.TokenExpiresAt != nil,
	)
	return true, nil
}

func buildTelemetryUpdate(snapshot TokenHealthSnapshot, now time.Time) TelemetryUpdate {
	status := httpapi.GoogleDirectOAuthStatusNotConfigured
	switch {
	case snapshot.NeedsReauth:
		status = httpapi.GoogleDirectOAuthStatusExpired
	case snapshot.Connected && snapshot.TokenHealthy:
		status = httpapi.GoogleDirectOAuthStatusConnected
	case snapshot.Connected && !snapshot.TokenHealthy:
		status = httpapi.GoogleDirectOAuthStatusExpired
	case strings.TrimSpace(snapshot.LastError) != "":
		status = httpapi.GoogleDirectOAuthStatusError
	case snapshot.Configured:
		status = httpapi.GoogleDirectOAuthStatusConfigured
	}

	email := sanitizeTelemetryString(snapshot.AccountEmail, 320)
	lastErr := sanitizeTelemetryString(snapshot.LastError, 500)
	if status == httpapi.GoogleDirectOAuthStatusConnected {
		lastErr = ""
	}
	var exp *time.Time
	if snapshot.TokenExpiresAt != nil && !snapshot.TokenExpiresAt.IsZero() {
		utc := snapshot.TokenExpiresAt.UTC()
		exp = &utc
	}
	updatedAt := now
	if snapshot.ObservedAt != nil && !snapshot.ObservedAt.IsZero() {
		updatedAt = snapshot.ObservedAt.UTC()
	}
	return TelemetryUpdate{
		Status:         status,
		AccountEmail:   email,
		TokenExpiresAt: exp,
		LastError:      lastErr,
		UpdatedAt:      updatedAt,
	}
}

func applyTelemetryUpdate(cfg *StoredConfig, update TelemetryUpdate) {
	cfg.Status = update.Status
	if update.AccountEmail != "" {
		cfg.AccountEmail = update.AccountEmail
	}
	if update.TokenExpiresAt != nil {
		exp := update.TokenExpiresAt.UTC()
		cfg.TokenExpiresAt = &exp
	}
	cfg.LastError = update.LastError
	cfg.UpdatedAt = update.UpdatedAt
}

func sanitizeTelemetryString(raw string, maxRunes int) string {
	redacted := RedactSensitiveText(raw)
	cleaned := strings.TrimSpace(strings.Map(func(r rune) rune {
		if r == '\x00' {
			return -1
		}
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, redacted))
	if utf8.RuneCountInString(cleaned) <= maxRunes {
		return cleaned
	}
	runes := []rune(cleaned)
	return string(runes[:maxRunes])
}

// GetConfig returns the redacted Direct Google OAuth status and Composio
// coexistence breakdown for (tenantID, accountID). Plaintext secrets are never
// returned.
func (s *Service) GetConfig(ctx context.Context, tenantID, accountID string) (httpapi.GoogleDirectOAuthConfigView, error) {
	if err := s.authorize(ctx, tenantID, accountID); err != nil {
		return httpapi.GoogleDirectOAuthConfigView{}, err
	}
	stored, found, err := s.repo.Get(ctx, tenantID, accountID)
	if err != nil {
		return httpapi.GoogleDirectOAuthConfigView{}, err
	}
	composioActive := s.composioGoogleProviders(ctx, accountID)
	return s.projectView(tenantID, stored, found, composioActive), nil
}

// SaveConfig validates, seals any write-only ClientSecret, and persists Direct
// Google OAuth configuration for (tenantID, accountID). Omitting or sending an
// empty ClientSecret preserves any existing sealed secret.
func (s *Service) SaveConfig(ctx context.Context, tenantID, accountID string, req httpapi.GoogleDirectOAuthConfigPutRequest) (httpapi.GoogleDirectOAuthConfigView, error) {
	if err := s.authorize(ctx, tenantID, accountID); err != nil {
		return httpapi.GoogleDirectOAuthConfigView{}, err
	}
	clientID := strings.TrimSpace(req.ClientId)
	if clientID == "" || len(clientID) > 512 || strings.ContainsAny(clientID, " \t") || containsControlChar(clientID) {
		return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("%w: client_id must be a non-empty OAuth client identifier", ErrInvalid)
	}
	scopes, err := NormalizeScopes(req.Scopes)
	if err != nil {
		return httpapi.GoogleDirectOAuthConfigView{}, err
	}

	existing, found, err := s.repo.Get(ctx, tenantID, accountID)
	if err != nil {
		return httpapi.GoogleDirectOAuthConfigView{}, err
	}

	authMode := AuthModeDirectOAuth
	if req.AuthMode != nil {
		if !req.AuthMode.Valid() {
			return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("%w: invalid auth_mode", ErrInvalid)
		}
		authMode = *req.AuthMode
	} else if found && existing.AuthMode.Valid() {
		authMode = existing.AuthMode
	}

	// Only pass non-empty ciphertext when a new ClientSecret is explicitly supplied;
	// leaving it nil lets Upsert preserve the latest stored ciphertext atomically
	// under concurrent saves so a scopes-only update cannot clobber a concurrent rotation.
	var ciphertext []byte
	if req.ClientSecret != nil {
		secret := strings.TrimSpace(*req.ClientSecret)
		if secret != "" {
			if len(secret) > 512 || containsControlChar(secret) {
				return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("%w: client_secret is invalid", ErrInvalid)
			}
			if s.box == nil {
				return httpapi.GoogleDirectOAuthConfigView{}, ErrStorageMissing
			}
			aad, aadErr := clientSecretAAD(tenantID, accountID)
			if aadErr != nil {
				return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("build Google OAuth client secret AAD: %w", aadErr)
			}
			sealed, sealErr := s.box.SealWithAAD([]byte(secret), aad)
			if sealErr != nil {
				return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("seal Google OAuth client secret: %w", sealErr)
			}
			ciphertext = sealed
		}
	}

	status := httpapi.GoogleDirectOAuthStatusConfigured
	if req.Status != nil {
		if !req.Status.Valid() {
			return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("%w: invalid connection status", ErrInvalid)
		}
		status = *req.Status
	} else if found && existing.Status == httpapi.GoogleDirectOAuthStatusConnected {
		status = httpapi.GoogleDirectOAuthStatusConnected
	}

	accountEmail := existing.AccountEmail
	if req.AccountEmail != nil {
		email := strings.TrimSpace(*req.AccountEmail)
		if len(email) > 320 || containsControlChar(email) {
			return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("%w: invalid account_email", ErrInvalid)
		}
		accountEmail = email
	}

	tokenExpiresAt := existing.TokenExpiresAt
	if req.TokenExpiresAt != nil {
		exp := req.TokenExpiresAt.UTC()
		tokenExpiresAt = &exp
	}

	lastError := existing.LastError
	if req.LastError != nil {
		msg := strings.TrimSpace(*req.LastError)
		if len(msg) > 500 || containsControlChar(msg) {
			return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("%w: invalid last_error", ErrInvalid)
		}
		lastError = RedactSensitiveText(msg)
	} else if status == httpapi.GoogleDirectOAuthStatusConnected || status == httpapi.GoogleDirectOAuthStatusConfigured {
		lastError = ""
	}

	saved, err := s.repo.Upsert(ctx, StoredConfig{
		TenantID:               tenantID,
		AccountID:              accountID,
		AuthMode:               authMode,
		ClientID:               clientID,
		ClientSecretCiphertext: ciphertext,
		Scopes:                 scopes,
		Status:                 status,
		AccountEmail:           accountEmail,
		TokenExpiresAt:         tokenExpiresAt,
		LastError:              lastError,
		UpdatedAt:              s.currentTime().UTC(),
	})
	if err != nil {
		return httpapi.GoogleDirectOAuthConfigView{}, err
	}
	s.logger.InfoContext(ctx, "direct_google.config_saved",
		"tenant_id", tenantID,
		"auth_mode", string(saved.AuthMode),
		"status", string(saved.Status),
		"scope_count", len(saved.Scopes),
		"client_secret_configured", len(saved.ClientSecretCiphertext) > 0,
	)
	composioActive := s.composioGoogleProviders(ctx, accountID)
	return s.projectView(tenantID, saved, true, composioActive), nil
}

// DeleteConfig removes the stored Direct Google OAuth configuration and sealed
// secret for (tenantID, accountID) without modifying Composio connections.
func (s *Service) DeleteConfig(ctx context.Context, tenantID, accountID string) error {
	if err := s.authorize(ctx, tenantID, accountID); err != nil {
		return err
	}
	if err := s.repo.Delete(ctx, tenantID, accountID); err != nil {
		return err
	}
	s.logger.InfoContext(ctx, "direct_google.config_deleted", "tenant_id", tenantID)
	return nil
}

func (s *Service) authorize(ctx context.Context, tenantID, accountID string) error {
	if s == nil || s.repo == nil {
		return ErrStorageMissing
	}
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(accountID) == "" {
		return ErrInvalid
	}
	member, err := s.repo.VerifyTenantMember(ctx, tenantID, accountID)
	if err != nil {
		return err
	}
	if !member {
		return ErrForbidden
	}
	return nil
}

func (s *Service) composioGoogleProviders(ctx context.Context, accountID string) map[string]bool {
	active := map[string]bool{}
	if s.composio == nil {
		return active
	}
	connections, err := s.composio.ListConnections(ctx, accountID)
	if err != nil {
		s.logger.WarnContext(ctx, "direct_google.list_composio_failed", "error", err)
		return active
	}
	for _, conn := range connections {
		if conn.Status == "active" {
			active[conn.Provider] = true
		}
	}
	return active
}

func (s *Service) projectView(tenantID string, stored StoredConfig, found bool, composioActive map[string]bool) httpapi.GoogleDirectOAuthConfigView {
	authMode := AuthModeDirectOAuth
	status := httpapi.GoogleDirectOAuthStatusNotConfigured
	scopes := []httpapi.GoogleDirectOAuthScope{}
	var clientIDPtr *string
	var emailPtr *string
	var lastErrPtr *string
	var tokenExpPtr *httpapi.Timestamp
	var updatedAtPtr *httpapi.Timestamp
	configured := false
	connected := false
	tokenHealthy := false
	secretConfigured := false

	if found {
		if stored.AuthMode.Valid() {
			authMode = stored.AuthMode
		}
		if stored.Status.Valid() {
			status = stored.Status
		}
		if len(stored.Scopes) > 0 {
			scopes = append([]httpapi.GoogleDirectOAuthScope(nil), stored.Scopes...)
		}
		if stored.ClientID != "" {
			id := stored.ClientID
			clientIDPtr = &id
			configured = true
		}
		secretConfigured = len(stored.ClientSecretCiphertext) > 0
		if stored.AccountEmail != "" {
			email := stored.AccountEmail
			emailPtr = &email
		}
		if stored.LastError != "" {
			msg := stored.LastError
			lastErrPtr = &msg
		}
		now := s.currentTime()
		if stored.TokenExpiresAt != nil && !stored.TokenExpiresAt.IsZero() {
			exp := stored.TokenExpiresAt.UTC()
			tokenExpPtr = &exp
			if status == httpapi.GoogleDirectOAuthStatusConnected && now.After(exp) {
				status = httpapi.GoogleDirectOAuthStatusExpired
			}
		}
		connected = configured && status == httpapi.GoogleDirectOAuthStatusConnected
		tokenHealthy = connected && (tokenExpPtr == nil || now.Before(*tokenExpPtr))
		if !stored.UpdatedAt.IsZero() {
			u := stored.UpdatedAt.UTC()
			updatedAtPtr = &u
		}
	} else if composioActive["gmail"] || composioActive["google_calendar"] || composioActive["googledrive"] {
		authMode = AuthModeComposio
	}

	return httpapi.GoogleDirectOAuthConfigView{
		TenantId:                tenantID,
		AuthMode:                authMode,
		Configured:              configured,
		Connected:               connected,
		Status:                  status,
		ClientId:                clientIDPtr,
		ClientSecretConfigured:  secretConfigured,
		Scopes:                  scopes,
		AvailableScopes:         AvailableScopes(),
		AccountEmail:            emailPtr,
		TokenExpiresAt:          tokenExpPtr,
		TokenHealthy:            tokenHealthy,
		LastError:               lastErrPtr,
		StorageAvailable:        s.box != nil,
		LoopbackRedirectPattern: LoopbackRedirectPattern,
		Services:                BuildServiceStatuses(composioActive, connected, scopes, authMode),
		Guardrails:              GuardrailSummary(),
		UpdatedAt:               updatedAtPtr,
	}
}

type pgRepository struct {
	pool *pgxpool.Pool
}

func (r *pgRepository) VerifyTenantMember(ctx context.Context, tenantID, accountID string) (bool, error) {
	var exists int
	err := r.pool.QueryRow(ctx, `
		SELECT 1
		FROM public.actors
		WHERE tenant_id = $1 AND account_id = $2 AND kind = 'human'
		LIMIT 1
	`, tenantID, accountID).Scan(&exists)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

func (r *pgRepository) Get(ctx context.Context, tenantID, accountID string) (StoredConfig, bool, error) {
	var row StoredConfig
	var authMode string
	var status string
	var scopesRaw []byte
	err := r.pool.QueryRow(ctx, `
		SELECT tenant_id, account_id, auth_mode, client_id, client_secret_ciphertext,
		       scopes_json, status, account_email, token_expires_at, last_error, updated_at
		FROM public.google_direct_oauth_configs
		WHERE tenant_id = $1 AND account_id = $2
	`, tenantID, accountID).Scan(
		&row.TenantID, &row.AccountID, &authMode, &row.ClientID, &row.ClientSecretCiphertext,
		&scopesRaw, &status, &row.AccountEmail, &row.TokenExpiresAt, &row.LastError, &row.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return StoredConfig{}, false, nil
	}
	if err != nil {
		return StoredConfig{}, false, err
	}
	row.AuthMode = httpapi.GoogleAuthMode(authMode)
	row.Status = httpapi.GoogleDirectOAuthConnectionStatus(status)
	if len(scopesRaw) > 0 {
		if err := json.Unmarshal(scopesRaw, &row.Scopes); err != nil {
			return StoredConfig{}, false, fmt.Errorf("decode direct google oauth scopes: %w", err)
		}
	}
	return row, true, nil
}

func (r *pgRepository) Upsert(ctx context.Context, cfg StoredConfig) (StoredConfig, error) {
	scopesJSON, err := json.Marshal(cfg.Scopes)
	if err != nil {
		return StoredConfig{}, err
	}
	var (
		persistedSecret []byte
		updatedAt       time.Time
	)
	err = r.pool.QueryRow(ctx, `
		INSERT INTO public.google_direct_oauth_configs (
			tenant_id, account_id, auth_mode, client_id, client_secret_ciphertext,
			scopes_json, status, account_email, token_expires_at, last_error, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, clock_timestamp())
		ON CONFLICT (tenant_id, account_id) DO UPDATE SET
			auth_mode = EXCLUDED.auth_mode,
			client_id = EXCLUDED.client_id,
			client_secret_ciphertext = CASE
				WHEN EXCLUDED.client_secret_ciphertext IS NOT NULL AND octet_length(EXCLUDED.client_secret_ciphertext) > 0
				THEN EXCLUDED.client_secret_ciphertext
				ELSE google_direct_oauth_configs.client_secret_ciphertext
			END,
			scopes_json = EXCLUDED.scopes_json,
			status = EXCLUDED.status,
			account_email = EXCLUDED.account_email,
			token_expires_at = EXCLUDED.token_expires_at,
			last_error = EXCLUDED.last_error,
			updated_at = clock_timestamp()
		RETURNING client_secret_ciphertext, updated_at
	`, cfg.TenantID, cfg.AccountID, string(cfg.AuthMode), cfg.ClientID, cfg.ClientSecretCiphertext,
		string(scopesJSON), string(cfg.Status), cfg.AccountEmail, cfg.TokenExpiresAt, cfg.LastError,
	).Scan(&persistedSecret, &updatedAt)
	if err != nil {
		return StoredConfig{}, err
	}
	cfg.ClientSecretCiphertext = persistedSecret
	cfg.UpdatedAt = updatedAt.UTC()
	return cfg, nil
}

func (r *pgRepository) Delete(ctx context.Context, tenantID, accountID string) error {
	_, err := r.pool.Exec(ctx, `
		DELETE FROM public.google_direct_oauth_configs
		WHERE tenant_id = $1 AND account_id = $2
	`, tenantID, accountID)
	return err
}

func (r *pgRepository) UpdateTelemetry(ctx context.Context, tenantID, accountID string, update TelemetryUpdate) (bool, error) {
	tag, err := r.pool.Exec(ctx, `
		UPDATE public.google_direct_oauth_configs
		SET status = $3,
		    account_email = CASE WHEN $4 <> '' THEN $4 ELSE account_email END,
		    token_expires_at = COALESCE($5, token_expires_at),
		    last_error = $6,
		    updated_at = clock_timestamp()
		WHERE tenant_id = $1 AND account_id = $2
	`, tenantID, accountID, string(update.Status), update.AccountEmail, update.TokenExpiresAt, update.LastError)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() > 0, nil
}

// MemoryRepository is a thread-safe in-memory Repository implementation for
// isolated unit and handler tests.
type MemoryRepository struct {
	mu      sync.Mutex
	members map[string]bool
	records map[string]StoredConfig
}

// NewMemoryRepository returns an empty in-memory Repository.
func NewMemoryRepository() *MemoryRepository {
	return &MemoryRepository{
		members: map[string]bool{},
		records: map[string]StoredConfig{},
	}
}

// GrantMember authorizes accountID within tenantID in the in-memory repository.
func (m *MemoryRepository) GrantMember(tenantID, accountID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.members[tenantID+":"+accountID] = true
}

// VerifyTenantMember reports whether accountID belongs to tenantID.
func (m *MemoryRepository) VerifyTenantMember(_ context.Context, tenantID, accountID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.members[tenantID+":"+accountID], nil
}

// Get fetches one stored configuration record.
func (m *MemoryRepository) Get(_ context.Context, tenantID, accountID string) (StoredConfig, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	rec, ok := m.records[tenantID+":"+accountID]
	if !ok {
		return StoredConfig{}, false, nil
	}
	return cloneStoredConfig(rec), true, nil
}

// Upsert saves or updates one configuration record.
func (m *MemoryRepository) Upsert(_ context.Context, cfg StoredConfig) (StoredConfig, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cfg.UpdatedAt.IsZero() {
		cfg.UpdatedAt = time.Now().UTC()
	}
	key := cfg.TenantID + ":" + cfg.AccountID
	stored := cloneStoredConfig(cfg)
	if len(stored.ClientSecretCiphertext) == 0 {
		if existing, ok := m.records[key]; ok && len(existing.ClientSecretCiphertext) > 0 {
			stored.ClientSecretCiphertext = append([]byte(nil), existing.ClientSecretCiphertext...)
		}
	}
	m.records[key] = stored
	return cloneStoredConfig(stored), nil
}

func cloneStoredConfig(cfg StoredConfig) StoredConfig {
	cloned := cfg
	if cfg.ClientSecretCiphertext != nil {
		cloned.ClientSecretCiphertext = append([]byte(nil), cfg.ClientSecretCiphertext...)
	}
	if cfg.Scopes != nil {
		cloned.Scopes = append([]httpapi.GoogleDirectOAuthScope(nil), cfg.Scopes...)
	}
	if cfg.TokenExpiresAt != nil {
		t := *cfg.TokenExpiresAt
		cloned.TokenExpiresAt = &t
	}
	return cloned
}

// Delete removes a stored configuration record.
func (m *MemoryRepository) Delete(_ context.Context, tenantID, accountID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.records, tenantID+":"+accountID)
	return nil
}

// UpdateTelemetry updates only observed token health telemetry fields without
// overwriting user-configured auth_mode, client_id, sealed client_secret, or scopes.
func (m *MemoryRepository) UpdateTelemetry(_ context.Context, tenantID, accountID string, update TelemetryUpdate) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := tenantID + ":" + accountID
	rec, ok := m.records[key]
	if !ok {
		return false, nil
	}
	applyTelemetryUpdate(&rec, update)
	m.records[key] = rec
	return true, nil
}
