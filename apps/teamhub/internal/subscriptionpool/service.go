// Package subscriptionpool manages multi-subscription account profiles,
// failover priorities, cooldown resets, and usage telemetry per Local Computer.
package subscriptionpool

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxAccountsPerComputer bounds the total number of subscription account
	// profiles stored for a single Local Computer.
	MaxAccountsPerComputer = 64
	// MaxLabelRunes is the maximum character length of a profile display label.
	MaxLabelRunes = 120
	// MaxHomeDirBytes is the maximum byte length of an account home directory path.
	MaxHomeDirBytes = 1024
	// MaxConfigRefBytes is the maximum byte length of an account config reference.
	MaxConfigRefBytes = 256
	// MinPriority is the highest-precedence numeric priority allowed on a profile.
	MinPriority = 1
	// MaxPriority is the lowest-precedence numeric priority allowed on a profile.
	MaxPriority = 1000
)

const (
	// ActionListAccounts authorizes reading the Computer's subscription account pool.
	ActionListAccounts = "list_subscription_accounts"
	// ActionAddAccount authorizes creating a new subscription account profile.
	ActionAddAccount = "add_subscription_account"
	// ActionUpdateAccount authorizes editing a subscription account profile.
	ActionUpdateAccount = "update_subscription_account"
	// ActionRemoveAccount authorizes removing a subscription account profile.
	ActionRemoveAccount = "remove_subscription_account"
	// ActionResetAccountCooldown authorizes clearing cooldown state on a profile.
	ActionResetAccountCooldown = "reset_subscription_account_cooldown"
	// ActionReadAccountsUsage authorizes reading aggregate usage and reset telemetry.
	ActionReadAccountsUsage = "read_subscription_accounts_usage"
)

const (
	// StatusReady marks a profile as healthy and eligible for failover selection.
	StatusReady = "ready"
	// StatusRateLimited marks a profile as cooling down after a quota error.
	StatusRateLimited = "rate_limited"
	// StatusAuthExpired marks a profile whose sign-in credentials need renewal.
	StatusAuthExpired = "auth_expired"
	// StatusDisabled marks a profile manually excluded from selection.
	StatusDisabled = "disabled"
)

var (
	// ErrInvalid indicates invalid subscription account input parameters.
	ErrInvalid = errors.New("invalid subscription account input")
	// ErrNotFound indicates the requested subscription account does not exist.
	ErrNotFound = errors.New("subscription account not found")
	// ErrForbidden indicates the caller is not permitted to mutate this pool.
	ErrForbidden = errors.New("subscription account operation forbidden")
	// ErrConflict indicates a duplicate profile label for the same runtime.
	ErrConflict = errors.New("subscription account label already exists for this runtime")
	// ErrLimitExceeded indicates the Computer reached MaxAccountsPerComputer.
	ErrLimitExceeded = errors.New("subscription account pool limit reached")
)

var supportedRuntimes = map[string]bool{
	"claude":      true,
	"codex":       true,
	"antigravity": true,
	"gemini":      true,
	"cursor":      true,
	"opencode":    true,
	"hermes":      true,
}

// Usage captures cumulative token and request counts for one subscription profile.
type Usage struct {
	InputTokens     int64
	OutputTokens    int64
	CacheReadTokens int64
	Requests        int64
	WindowResetAt   *time.Time
	UpdatedAt       *time.Time
}

// Account is one named subscription account profile bound to a Local Computer.
type Account struct {
	ID              string
	ComputerID      string
	TenantID        string
	OwnerActorID    string
	Runtime         string
	Label           string
	HomeDir         string
	ConfigRef       string
	Priority        int
	Enabled         bool
	Status          string
	CooldownUntil   *time.Time
	BucketCooldowns map[string]time.Time
	AccountEmail    string
	AccountSubject  string
	IsNativeActive  bool
	StorageMode     string
	LastError       string
	Usage           Usage
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// Summary aggregates health counts and token telemetry across a pool view.
type Summary struct {
	TotalProfiles        int
	ReadyProfiles        int
	RateLimitedProfiles  int
	AuthExpiredProfiles  int
	DisabledProfiles     int
	EarliestResetAt      *time.Time
	TotalInputTokens     int64
	TotalOutputTokens    int64
	TotalCacheReadTokens int64
	TotalRequests        int64
}

// PoolView is the subscription account pool state returned for a Local Computer.
type PoolView struct {
	ComputerID    string
	ViewerIsOwner bool
	Accounts      []Account
	Summary       Summary
}

// UsageView is the usage and reset-window telemetry view for a Local Computer.
type UsageView struct {
	ComputerID string
	Accounts   []Account
	Summary    Summary
}

// CreateInput holds parameters for adding a subscription account profile.
type CreateInput struct {
	Runtime   string
	Label     string
	HomeDir   string
	ConfigRef string
	Priority  *int
	Enabled   *bool
}

// UpdateInput holds optional patch fields for updating a subscription profile.
type UpdateInput struct {
	Label     *string
	HomeDir   *string
	ConfigRef *string
	Priority  *int
	Enabled   *bool
}

// Service manages subscription account profiles in PostgreSQL.
type Service struct {
	pool                   *pgxpool.Pool
	mu                     sync.RWMutex
	now                    func() time.Time
	onAccountReady         func(ctx context.Context, tenantID, runtime string)
	syncPusher             SyncPusher
	antigravityVaultCaller AntigravityVaultCaller
	logger                 *slog.Logger
}

// New constructs a subscription account pool service backed by pool.
func New(pool *pgxpool.Pool) *Service {
	return &Service{
		pool: pool,
		now:  func() time.Time { return time.Now().UTC() },
	}
}

// SetOnAccountReady registers a hook invoked after a profile becomes ready
// (created enabled, re-enabled, or cooldown reset) so waiting quota tasks can
// wake early.
func (s *Service) SetOnAccountReady(fn func(ctx context.Context, tenantID, runtime string)) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.onAccountReady = fn
	s.mu.Unlock()
}

func (s *Service) notifyAccountReady(ctx context.Context, tenantID, runtime string) {
	if s == nil {
		return
	}
	s.mu.RLock()
	fn := s.onAccountReady
	s.mu.RUnlock()
	if fn != nil {
		fn(ctx, tenantID, runtime)
	}
}

func lockComputerPoolTx(ctx context.Context, tx pgx.Tx, computerID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('subscription_pool:' || $1::text, 0))`, computerID)
	return err
}

// NormalizeRuntime validates and lowercases a subscription runtime identifier.
func NormalizeRuntime(raw string) (string, error) {
	normalized := strings.ToLower(strings.TrimSpace(raw))
	if !supportedRuntimes[normalized] {
		return "", fmt.Errorf("%w: unsupported runtime %q", ErrInvalid, raw)
	}
	return normalized, nil
}

// ComputeSummary aggregates health counts, earliest reset time, and token
// usage totals across accounts.
func ComputeSummary(accounts []Account) Summary {
	summary := Summary{TotalProfiles: len(accounts)}
	for _, acct := range accounts {
		switch acct.Status {
		case StatusReady:
			summary.ReadyProfiles++
		case StatusRateLimited:
			summary.RateLimitedProfiles++
			if acct.CooldownUntil != nil {
				ts := acct.CooldownUntil.UTC()
				if summary.EarliestResetAt == nil || ts.Before(*summary.EarliestResetAt) {
					copyTS := ts
					summary.EarliestResetAt = &copyTS
				}
			}
		case StatusAuthExpired:
			summary.AuthExpiredProfiles++
		case StatusDisabled:
			summary.DisabledProfiles++
		}
		summary.TotalInputTokens += acct.Usage.InputTokens
		summary.TotalOutputTokens += acct.Usage.OutputTokens
		summary.TotalCacheReadTokens += acct.Usage.CacheReadTokens
		summary.TotalRequests += acct.Usage.Requests
	}
	return summary
}

// List returns the subscription account pool for computerID, automatically
// clearing any expired cooldowns before computing the summary. When
// viewerIsOwner is false, filesystem paths and config references are redacted.
func (s *Service) List(ctx context.Context, computerID string, viewerIsOwner bool, runtimeFilter string) (PoolView, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(computerID) == "" {
		return PoolView{}, ErrInvalid
	}
	filter, err := normalizeOptionalRuntimeFilter(runtimeFilter)
	if err != nil {
		return PoolView{}, err
	}
	accounts, err := s.listAccounts(ctx, computerID, viewerIsOwner, filter)
	if err != nil {
		return PoolView{}, err
	}
	return PoolView{
		ComputerID:    computerID,
		ViewerIsOwner: viewerIsOwner,
		Accounts:      accounts,
		Summary:       ComputeSummary(accounts),
	}, nil
}

// Usage returns cumulative token and reset-window telemetry for computerID.
func (s *Service) Usage(ctx context.Context, computerID string, viewerIsOwner bool, runtimeFilter string) (UsageView, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(computerID) == "" {
		return UsageView{}, ErrInvalid
	}
	filter, err := normalizeOptionalRuntimeFilter(runtimeFilter)
	if err != nil {
		return UsageView{}, err
	}
	accounts, err := s.listAccounts(ctx, computerID, viewerIsOwner, filter)
	if err != nil {
		return UsageView{}, err
	}
	return UsageView{
		ComputerID: computerID,
		Accounts:   accounts,
		Summary:    ComputeSummary(accounts),
	}, nil
}

// Create validates and inserts a new subscription account profile for
// computerID. When the new profile starts ready, any registered onAccountReady
// callback is invoked after commit.
func (s *Service) Create(ctx context.Context, tenantID, ownerActorID, computerID string, input CreateInput) (Account, error) {
	if s == nil || s.pool == nil || tenantID == "" || ownerActorID == "" || computerID == "" {
		return Account{}, ErrInvalid
	}
	normalized, err := normalizeCreateInput(input)
	if err != nil {
		return Account{}, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Account{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockComputerPoolTx(ctx, tx, computerID); err != nil {
		return Account{}, err
	}

	queries := store.New(tx)
	count, err := queries.CountLocalComputerSubscriptionAccounts(ctx, computerID)
	if err != nil {
		return Account{}, err
	}
	if count >= MaxAccountsPerComputer {
		return Account{}, ErrLimitExceeded
	}

	priority := normalized.priority
	if priority == 0 {
		maxPriority, err := queries.MaxSubscriptionAccountPriorityForRuntime(ctx, store.MaxSubscriptionAccountPriorityForRuntimeParams{
			ComputerID: computerID,
			Runtime:    normalized.runtime,
		})
		if err != nil {
			return Account{}, err
		}
		priority = int(maxPriority) + 1
		if priority < MinPriority {
			priority = MinPriority
		}
		if priority > MaxPriority {
			priority = MaxPriority
		}
	}

	status := StatusReady
	if !normalized.enabled {
		status = StatusDisabled
	}

	row, err := queries.CreateLocalComputerSubscriptionAccount(ctx, store.CreateLocalComputerSubscriptionAccountParams{
		ID:           ids.New("subacct"),
		ComputerID:   computerID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Runtime:      normalized.runtime,
		Label:        normalized.label,
		HomeDir:      normalized.homeDir,
		ConfigRef:    normalized.configRef,
		Priority:     int32(priority),
		Enabled:      normalized.enabled,
		Status:       status,
	})
	if err != nil {
		if isUniqueViolation(err) {
			return Account{}, ErrConflict
		}
		return Account{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Account{}, err
	}
	created := accountFromRow(row, true, s.currentTime())
	s.pushConfigToDaemon(ctx, tenantID, ownerActorID, computerID, nil)
	if created.Enabled && created.Status == StatusReady {
		s.notifyAccountReady(ctx, tenantID, created.Runtime)
	}
	return created, nil
}

// Update edits an existing subscription account profile's metadata, priority,
// or enabled state. Re-enabling a previously disabled account triggers
// onAccountReady so waiting quota tasks can resume.
func (s *Service) Update(ctx context.Context, tenantID, computerID, accountID string, input UpdateInput) (Account, error) {
	if s == nil || s.pool == nil || tenantID == "" || computerID == "" || strings.TrimSpace(accountID) == "" {
		return Account{}, ErrInvalid
	}
	if input.Label == nil && input.HomeDir == nil && input.ConfigRef == nil && input.Priority == nil && input.Enabled == nil {
		return Account{}, fmt.Errorf("%w: at least one field must be provided", ErrInvalid)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Account{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockComputerPoolTx(ctx, tx, computerID); err != nil {
		return Account{}, err
	}

	queries := store.New(tx)
	existingRow, err := queries.GetLocalComputerSubscriptionAccount(ctx, store.GetLocalComputerSubscriptionAccountParams{
		ID:         strings.TrimSpace(accountID),
		ComputerID: computerID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Account{}, ErrNotFound
	}
	if err != nil {
		return Account{}, err
	}

	label := existingRow.Label
	if input.Label != nil {
		cleanLabel, err := normalizeLabel(*input.Label)
		if err != nil {
			return Account{}, err
		}
		label = cleanLabel
	}
	homeDir := existingRow.HomeDir
	if input.HomeDir != nil {
		cleanHomeDir, err := normalizeHomeDir(*input.HomeDir)
		if err != nil {
			return Account{}, err
		}
		homeDir = cleanHomeDir
	}
	configRef := existingRow.ConfigRef
	if input.ConfigRef != nil {
		cleanConfigRef, err := normalizeConfigRef(*input.ConfigRef)
		if err != nil {
			return Account{}, err
		}
		configRef = cleanConfigRef
	}
	priority := int(existingRow.Priority)
	if input.Priority != nil {
		if *input.Priority < MinPriority || *input.Priority > MaxPriority {
			return Account{}, fmt.Errorf("%w: priority must be between %d and %d", ErrInvalid, MinPriority, MaxPriority)
		}
		priority = *input.Priority
	}

	now := s.currentTime()
	enabled := existingRow.Enabled
	status := existingRow.Status
	cooldown := existingRow.CooldownUntil
	wasReady := existingRow.Enabled && existingRow.Status == StatusReady

	if input.Enabled != nil {
		enabled = *input.Enabled
		if !enabled {
			status = StatusDisabled
			cooldown = pgtype.Timestamptz{}
		} else if !existingRow.Enabled || status == StatusDisabled {
			status = StatusReady
			cooldown = pgtype.Timestamptz{}
		}
	}
	if enabled && status == StatusRateLimited && cooldown.Valid && !cooldown.Time.After(now) {
		status = StatusReady
		cooldown = pgtype.Timestamptz{}
	}

	updatedRow, err := queries.UpdateLocalComputerSubscriptionAccount(ctx, store.UpdateLocalComputerSubscriptionAccountParams{
		Label:         label,
		HomeDir:       homeDir,
		ConfigRef:     configRef,
		Priority:      int32(priority),
		Enabled:       enabled,
		Status:        status,
		CooldownUntil: cooldown,
		ID:            existingRow.ID,
		ComputerID:    computerID,
	})
	if err != nil {
		if isUniqueViolation(err) {
			return Account{}, ErrConflict
		}
		return Account{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Account{}, err
	}

	updated := accountFromRow(updatedRow, true, now)
	s.pushConfigToDaemon(ctx, updated.TenantID, updated.OwnerActorID, computerID, nil)
	if !wasReady && updated.Enabled && updated.Status == StatusReady {
		s.notifyAccountReady(ctx, tenantID, updated.Runtime)
	}
	return updated, nil
}

// Delete removes one subscription account profile from computerID.
func (s *Service) Delete(ctx context.Context, computerID, accountID string) error {
	if s == nil || s.pool == nil || computerID == "" || strings.TrimSpace(accountID) == "" {
		return ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockComputerPoolTx(ctx, tx, computerID); err != nil {
		return err
	}

	queries := store.New(tx)
	existing, err := queries.GetLocalComputerSubscriptionAccount(ctx, store.GetLocalComputerSubscriptionAccountParams{
		ID:         strings.TrimSpace(accountID),
		ComputerID: computerID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	rows, err := queries.DeleteLocalComputerSubscriptionAccount(ctx, store.DeleteLocalComputerSubscriptionAccountParams{
		ID:         existing.ID,
		ComputerID: computerID,
	})
	if err != nil {
		return err
	}
	if rows == 0 {
		return ErrNotFound
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	s.pushConfigToDaemon(ctx, existing.TenantID, existing.OwnerActorID, computerID, nil)
	return nil
}

// ResetCooldown clears rate-limit or auth-expired state on accountID so it
// immediately re-enters failover rotation, then invokes onAccountReady if the
// account is enabled.
func (s *Service) ResetCooldown(ctx context.Context, tenantID, computerID, accountID string) (Account, error) {
	if s == nil || s.pool == nil || tenantID == "" || computerID == "" || strings.TrimSpace(accountID) == "" {
		return Account{}, ErrInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Account{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := lockComputerPoolTx(ctx, tx, computerID); err != nil {
		return Account{}, err
	}

	row, err := store.New(tx).ResetLocalComputerSubscriptionAccountCooldown(ctx, store.ResetLocalComputerSubscriptionAccountCooldownParams{
		ID:         strings.TrimSpace(accountID),
		ComputerID: computerID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Account{}, ErrNotFound
	}
	if err != nil {
		return Account{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Account{}, err
	}
	updated := accountFromRow(row, true, s.currentTime())
	s.pushConfigToDaemon(ctx, updated.TenantID, updated.OwnerActorID, computerID, []string{updated.ID})
	if updated.Enabled && updated.Status == StatusReady {
		s.notifyAccountReady(ctx, tenantID, updated.Runtime)
	}
	return updated, nil
}

func (s *Service) listAccounts(ctx context.Context, computerID string, viewerIsOwner bool, runtimeFilter string) ([]Account, error) {
	queries := store.New(s.pool)
	now := s.currentTime()
	if err := queries.ClearExpiredSubscriptionAccountCooldowns(ctx, store.ClearExpiredSubscriptionAccountCooldownsParams{
		ComputerID: computerID,
		NowAt:      pgtype.Timestamptz{Time: now, Valid: true},
	}); err != nil {
		return nil, err
	}
	rows, err := queries.ListLocalComputerSubscriptionAccounts(ctx, store.ListLocalComputerSubscriptionAccountsParams{
		ComputerID:    computerID,
		RuntimeFilter: runtimeFilter,
	})
	if err != nil {
		return nil, err
	}
	accounts := make([]Account, 0, len(rows))
	for _, row := range rows {
		accounts = append(accounts, accountFromRow(row, viewerIsOwner, now))
	}
	return accounts, nil
}

func (s *Service) currentTime() time.Time {
	if s != nil {
		s.mu.RLock()
		nowFn := s.now
		s.mu.RUnlock()
		if nowFn != nil {
			return nowFn().UTC()
		}
	}
	return time.Now().UTC()
}

type normalizedCreateInput struct {
	runtime   string
	label     string
	homeDir   string
	configRef string
	priority  int
	enabled   bool
}

func normalizeCreateInput(input CreateInput) (normalizedCreateInput, error) {
	runtime, err := NormalizeRuntime(input.Runtime)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	label, err := normalizeLabel(input.Label)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	homeDir, err := normalizeHomeDir(input.HomeDir)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	configRef, err := normalizeConfigRef(input.ConfigRef)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	priority := 0
	if input.Priority != nil {
		if *input.Priority < MinPriority || *input.Priority > MaxPriority {
			return normalizedCreateInput{}, fmt.Errorf("%w: priority must be between %d and %d", ErrInvalid, MinPriority, MaxPriority)
		}
		priority = *input.Priority
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	return normalizedCreateInput{
		runtime:   runtime,
		label:     label,
		homeDir:   homeDir,
		configRef: configRef,
		priority:  priority,
		enabled:   enabled,
	}, nil
}

func normalizeOptionalRuntimeFilter(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	return NormalizeRuntime(trimmed)
}

func normalizeLabel(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%w: label is required", ErrInvalid)
	}
	if strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", fmt.Errorf("%w: label must be single-line text", ErrInvalid)
	}
	if utf8.RuneCountInString(trimmed) > MaxLabelRunes {
		return "", fmt.Errorf("%w: label exceeds %d characters", ErrInvalid, MaxLabelRunes)
	}
	return trimmed, nil
}

func normalizeHomeDir(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if len(trimmed) > MaxHomeDirBytes || strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", fmt.Errorf("%w: home_dir is invalid", ErrInvalid)
	}
	if !isSafeAbsoluteOrHomePath(trimmed) {
		return "", fmt.Errorf("%w: home_dir must be a non-root absolute or ~/ path without parent traversal", ErrInvalid)
	}
	return trimmed, nil
}

func normalizeConfigRef(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) > MaxConfigRefBytes || strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", fmt.Errorf("%w: config_ref is invalid", ErrInvalid)
	}
	return trimmed, nil
}

func isSafeAbsoluteOrHomePath(raw string) bool {
	// Reject parent-directory traversal segments regardless of slash style.
	normalizedSlashes := strings.ReplaceAll(raw, "\\", "/")
	for _, seg := range strings.Split(normalizedSlashes, "/") {
		if seg == ".." {
			return false
		}
	}
	if strings.HasPrefix(raw, "/") {
		return strings.Trim(raw, "/") != ""
	}
	if strings.HasPrefix(raw, "~/") {
		return strings.Trim(raw[2:], "/") != ""
	}
	if len(raw) >= 3 &&
		((raw[0] >= 'A' && raw[0] <= 'Z') || (raw[0] >= 'a' && raw[0] <= 'z')) &&
		raw[1] == ':' && (raw[2] == '\\' || raw[2] == '/') {
		return strings.Trim(raw[3:], "\\/") != ""
	}
	return false
}

func accountFromRow(row store.LocalComputerSubscriptionAccount, includePrivate bool, now time.Time) Account {
	acct := Account{
		ID:             row.ID,
		ComputerID:     row.ComputerID,
		TenantID:       row.TenantID,
		OwnerActorID:   row.OwnerActorID,
		Runtime:        row.Runtime,
		Label:          row.Label,
		Priority:       int(row.Priority),
		Enabled:        row.Enabled,
		Status:         row.Status,
		IsNativeActive: row.IsNativeActive,
		StorageMode:    strings.TrimSpace(row.StorageMode),
		LastError:      row.LastError,
		Usage: Usage{
			InputTokens:     row.InputTokens,
			OutputTokens:    row.OutputTokens,
			CacheReadTokens: row.CacheReadTokens,
			Requests:        row.RequestsCount,
		},
		CreatedAt: row.CreatedAt.Time.UTC(),
		UpdatedAt: row.UpdatedAt.Time.UTC(),
	}
	if includePrivate {
		acct.HomeDir = row.HomeDir
		acct.ConfigRef = row.ConfigRef
		acct.AccountEmail = strings.TrimSpace(row.AccountEmail)
		acct.AccountSubject = strings.TrimSpace(row.AccountSubject)
	}
	if row.CooldownUntil.Valid {
		ts := row.CooldownUntil.Time.UTC()
		acct.CooldownUntil = &ts
	}
	if activeBuckets := parseActiveBucketCooldownsJSON(row.BucketCooldowns, now); len(activeBuckets) > 0 {
		acct.BucketCooldowns = activeBuckets
	}
	if row.WindowResetAt.Valid {
		ts := row.WindowResetAt.Time.UTC()
		acct.Usage.WindowResetAt = &ts
	}
	if row.UsageUpdatedAt.Valid {
		ts := row.UsageUpdatedAt.Time.UTC()
		acct.Usage.UpdatedAt = &ts
	}
	return acct
}

func parseActiveBucketCooldownsJSON(raw []byte, now time.Time) map[string]time.Time {
	if len(raw) == 0 {
		return nil
	}
	var parsed map[string]string
	if err := json.Unmarshal(raw, &parsed); err != nil || len(parsed) == 0 {
		return nil
	}
	out := make(map[string]time.Time, len(parsed))
	for bucket, tsRaw := range parsed {
		key := strings.ToLower(strings.TrimSpace(bucket))
		if key == "" {
			continue
		}
		ts := parseOptionalRFC3339(tsRaw)
		if ts == nil || !ts.After(now) {
			continue
		}
		out[key] = ts.UTC()
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}
