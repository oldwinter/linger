package directgoogle

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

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

// Repository abstracts persistence and tenant-membership verification for
// Direct Google OAuth configuration.
type Repository interface {
	VerifyTenantMember(ctx context.Context, tenantID, accountID string) (bool, error)
	Get(ctx context.Context, tenantID, accountID string) (StoredConfig, bool, error)
	Upsert(ctx context.Context, cfg StoredConfig) (StoredConfig, error)
	Delete(ctx context.Context, tenantID, accountID string) error
}

// Service manages tenant-scoped Direct Google OAuth configuration, secret
// sealing, and coexistence status alongside Composio.
type Service struct {
	repo     Repository
	box      *secretbox.Box
	composio ComposioConnectionLister
	logger   *slog.Logger
	now      func() time.Time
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
	if now != nil {
		s.now = now
	}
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
	if clientID == "" || len(clientID) > 512 || strings.ContainsAny(clientID, " \t\r\n\x00") {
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

	ciphertext := existing.ClientSecretCiphertext
	if req.ClientSecret != nil {
		secret := strings.TrimSpace(*req.ClientSecret)
		if secret != "" {
			if len(secret) > 512 || strings.ContainsAny(secret, "\r\n\x00") {
				return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("%w: client_secret is invalid", ErrInvalid)
			}
			if s.box == nil {
				return httpapi.GoogleDirectOAuthConfigView{}, ErrStorageMissing
			}
			sealed, sealErr := s.box.Seal([]byte(secret))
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
		if len(email) > 320 || strings.ContainsAny(email, "\r\n\x00") {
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
		if len(msg) > 500 || strings.ContainsAny(msg, "\r\n\x00") {
			return httpapi.GoogleDirectOAuthConfigView{}, fmt.Errorf("%w: invalid last_error", ErrInvalid)
		}
		lastError = msg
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
		UpdatedAt:              s.now().UTC(),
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
		if stored.TokenExpiresAt != nil && !stored.TokenExpiresAt.IsZero() {
			exp := stored.TokenExpiresAt.UTC()
			tokenExpPtr = &exp
			if status == httpapi.GoogleDirectOAuthStatusConnected && s.now().After(exp) {
				status = httpapi.GoogleDirectOAuthStatusExpired
			}
		}
		connected = configured && status == httpapi.GoogleDirectOAuthStatusConnected
		tokenHealthy = connected && (tokenExpPtr == nil || s.now().Before(*tokenExpPtr))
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
	var updatedAt time.Time
	err = r.pool.QueryRow(ctx, `
		INSERT INTO public.google_direct_oauth_configs (
			tenant_id, account_id, auth_mode, client_id, client_secret_ciphertext,
			scopes_json, status, account_email, token_expires_at, last_error, updated_at
		) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, clock_timestamp())
		ON CONFLICT (tenant_id, account_id) DO UPDATE SET
			auth_mode = EXCLUDED.auth_mode,
			client_id = EXCLUDED.client_id,
			client_secret_ciphertext = EXCLUDED.client_secret_ciphertext,
			scopes_json = EXCLUDED.scopes_json,
			status = EXCLUDED.status,
			account_email = EXCLUDED.account_email,
			token_expires_at = EXCLUDED.token_expires_at,
			last_error = EXCLUDED.last_error,
			updated_at = clock_timestamp()
		RETURNING updated_at
	`, cfg.TenantID, cfg.AccountID, string(cfg.AuthMode), cfg.ClientID, cfg.ClientSecretCiphertext,
		string(scopesJSON), string(cfg.Status), cfg.AccountEmail, cfg.TokenExpiresAt, cfg.LastError,
	).Scan(&updatedAt)
	if err != nil {
		return StoredConfig{}, err
	}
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
	return rec, ok, nil
}

// Upsert saves or updates one configuration record.
func (m *MemoryRepository) Upsert(_ context.Context, cfg StoredConfig) (StoredConfig, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if cfg.UpdatedAt.IsZero() {
		cfg.UpdatedAt = time.Now().UTC()
	}
	m.records[cfg.TenantID+":"+cfg.AccountID] = cfg
	return cfg, nil
}

// Delete removes a stored configuration record.
func (m *MemoryRepository) Delete(_ context.Context, tenantID, accountID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.records, tenantID+":"+accountID)
	return nil
}
