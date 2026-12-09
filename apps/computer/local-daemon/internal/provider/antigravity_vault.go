package provider

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	// AntigravityVaultDirname is the private owner-only subdirectory under the
	// Daemon state directory holding native Antigravity Account Vault metadata
	// and host-local credential snapshots (0700 dirs, 0600 files).
	AntigravityVaultDirname = "antigravity-accounts"

	antigravityVaultMetadataFilename   = "accounts.json"
	antigravityVaultCredentialsDirname = "credentials"
	antigravityVaultMaxAccounts        = 64
	antigravityVaultMaxMetadataBytes   = 2 * 1024 * 1024
	antigravityVaultMaxCredentialBytes = 4 * 1024 * 1024
	antigravityVaultMaxDisplayName     = 120
	antigravityVaultMaxPriority        = 1000
	antigravityUserInfoEndpoint        = "https://openidconnect.googleapis.com/v1/userinfo"
	antigravityUserInfoTimeout         = 5 * time.Second
	antigravityUserInfoMaxBodyBytes    = 64 * 1024
)

var antigravityVaultAccountIDPattern = regexp.MustCompile(`^agvacct_[a-f0-9]{16,32}$`)

// Sentinel errors returned by AntigravityVault. None of these errors ever
// include raw OAuth tokens, Keychain secrets, or upstream response bodies.
var (
	ErrAntigravityVaultInvalid           = errors.New("antigravity vault input is invalid")
	ErrAntigravityVaultNotFound          = errors.New("antigravity account was not found in vault")
	ErrAntigravityVaultConflict          = errors.New("antigravity account conflicts with an existing entry")
	ErrAntigravityVaultFull              = errors.New("antigravity account vault has reached its capacity")
	ErrAntigravityVaultNotSignedIn       = errors.New("no active antigravity native login was found on this computer")
	ErrAntigravityVaultAccountActive     = errors.New("cannot remove the currently active antigravity account; switch to another account first")
	ErrAntigravityVaultCredentialMissing = errors.New("saved antigravity credential snapshot is missing or unreadable")
)

// AntigravityUserInfo holds strictly non-secret identity fields returned from
// Google's OIDC userinfo endpoint when id_token lacks email or subject claims.
type AntigravityUserInfo struct {
	Subject string
	Email   string
	Name    string
}

// AntigravityVaultCurrentAccount holds strictly secret-free metadata describing
// the active native Antigravity login currently detected on the host Computer.
type AntigravityVaultCurrentAccount struct {
	Present        bool                                            `json:"present"`
	Saved          bool                                            `json:"saved"`
	AccountID      string                                          `json:"account_id,omitempty"`
	Email          string                                          `json:"email,omitempty"`
	DisplayName    string                                          `json:"display_name,omitempty"`
	Subject        string                                          `json:"subject,omitempty"`
	AuthMethod     string                                          `json:"auth_method,omitempty"`
	AccountKeyHash string                                          `json:"account_key_hash,omitempty"`
	StorageMode    localworkspace.AntigravityCredentialStorageMode `json:"storage_mode"`
	Revision       string                                          `json:"revision,omitempty"`
}

// AntigravityVaultAccount holds strictly secret-free metadata for one saved
// account in the host-local native Antigravity Account Vault. Raw OAuth tokens
// are never stored on this struct and never leave the host Computer.
type AntigravityVaultAccount struct {
	ID              string                                          `json:"id"`
	Email           string                                          `json:"email,omitempty"`
	DisplayName     string                                          `json:"display_name"`
	Subject         string                                          `json:"subject,omitempty"`
	AuthMethod      string                                          `json:"auth_method,omitempty"`
	AccountKeyHash  string                                          `json:"account_key_hash"`
	IsActive        bool                                            `json:"is_active"`
	StorageMode     localworkspace.AntigravityCredentialStorageMode `json:"storage_mode"`
	Priority        int                                             `json:"priority"`
	Enabled         bool                                            `json:"enabled"`
	Status          SubscriptionProfileStatus                       `json:"status"`
	CooldownUntil   *time.Time                                      `json:"cooldown_until,omitempty"`
	BucketCooldowns map[string]time.Time                            `json:"bucket_cooldowns,omitempty"`
	LastError       string                                          `json:"last_error,omitempty"`
	Usage           SubscriptionUsageSnapshot                       `json:"usage"`
	CreatedAt       time.Time                                       `json:"created_at"`
	UpdatedAt       time.Time                                       `json:"updated_at"`
}

// AntigravityVaultSnapshot is the complete, strictly secret-free view returned
// by Vault reads and mutations.
type AntigravityVaultSnapshot struct {
	StorageMode     localworkspace.AntigravityCredentialStorageMode `json:"storage_mode"`
	Revision        string                                          `json:"revision,omitempty"`
	CurrentAccount  AntigravityVaultCurrentAccount                  `json:"current_account"`
	Accounts        []AntigravityVaultAccount                       `json:"accounts"`
	Changed         *bool                                           `json:"changed,omitempty"`
	Deduplicated    *bool                                           `json:"deduplicated,omitempty"`
	TargetAccountID string                                          `json:"target_account_id,omitempty"`
	InvalidatedOK   *bool                                           `json:"invalidated_ok,omitempty"`
}

// AntigravityVaultUpdateInput patches mutable metadata on a saved Vault account.
type AntigravityVaultUpdateInput struct {
	DisplayName *string
	Priority    *int
	Enabled     *bool
}

// AntigravityVaultOptions configures a host-local native Antigravity Account Vault.
type AntigravityVaultOptions struct {
	// Dir is the private 0700 directory for accounts.json and credentials/*.json.
	// When empty, the Vault stays purely in memory (useful for unit tests).
	Dir string
	// Switcher performs serialized CAS credential reads and writes against the
	// native OS Keychain or file store.
	Switcher *localworkspace.AntigravityCredentialSwitcher
	// Cooldown clears Antigravity single-account cooldown entries when resetting
	// cooldowns on the active account.
	Cooldown *QuotaCooldownTracker
	// Environment resolves the default host environment when callers pass nil.
	Environment func() map[string]string
	// Probe overrides zero-prompt storage mode + revision detection (tests).
	Probe func(environment map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool)
	// FetchUserInfo overrides Google OIDC userinfo lookup (tests).
	FetchUserInfo func(ctx context.Context, accessToken string) (AntigravityUserInfo, error)
	// Now overrides clock reads for deterministic tests.
	Now func() time.Time
	// Logger receives strictly redacted operational log entries.
	Logger *slog.Logger
	// OnChange runs outside Vault locks whenever accounts or cooldowns mutate.
	OnChange func(snapshot AntigravityVaultSnapshot)
}

type storedAntigravityVaultAccount struct {
	ID              string                                          `json:"id"`
	Email           string                                          `json:"email,omitempty"`
	DisplayName     string                                          `json:"display_name"`
	Subject         string                                          `json:"subject,omitempty"`
	AuthMethod      string                                          `json:"auth_method,omitempty"`
	AccountKeyHash  string                                          `json:"account_key_hash"`
	RawKeyHash      string                                          `json:"raw_key_hash,omitempty"`
	PayloadDigest   string                                          `json:"payload_digest,omitempty"`
	StorageMode     localworkspace.AntigravityCredentialStorageMode `json:"storage_mode"`
	LastRevision    string                                          `json:"last_revision,omitempty"`
	Priority        int                                             `json:"priority"`
	Enabled         bool                                            `json:"enabled"`
	Status          SubscriptionProfileStatus                       `json:"status"`
	CooldownUntil   *time.Time                                      `json:"cooldown_until,omitempty"`
	BucketCooldowns map[string]time.Time                            `json:"bucket_cooldowns,omitempty"`
	LastError       string                                          `json:"last_error,omitempty"`
	Usage           SubscriptionUsageSnapshot                       `json:"usage"`
	CreatedAt       time.Time                                       `json:"created_at"`
	UpdatedAt       time.Time                                       `json:"updated_at"`
}

type storedAntigravityActiveCache struct {
	Revision       string                                          `json:"revision,omitempty"`
	AccountID      string                                          `json:"account_id,omitempty"`
	Email          string                                          `json:"email,omitempty"`
	DisplayName    string                                          `json:"display_name,omitempty"`
	Subject        string                                          `json:"subject,omitempty"`
	AuthMethod     string                                          `json:"auth_method,omitempty"`
	AccountKeyHash string                                          `json:"account_key_hash,omitempty"`
	RawKeyHash     string                                          `json:"raw_key_hash,omitempty"`
	PayloadDigest  string                                          `json:"payload_digest,omitempty"`
	StorageMode    localworkspace.AntigravityCredentialStorageMode `json:"storage_mode,omitempty"`
}

type persistedAntigravityVault struct {
	Version  int                             `json:"version"`
	Active   storedAntigravityActiveCache    `json:"active,omitempty"`
	Accounts []storedAntigravityVaultAccount `json:"accounts"`
}

// AntigravityVault persists host-local native Antigravity accounts with 0700
// directories and 0600 files, matches active logins with zero macOS Keychain
// prompts on list, performs serialized CAS switches via AntigravityCredentialSwitcher,
// and implements bucketed auto-failover across saved accounts.
type AntigravityVault struct {
	// switchMu serializes save_current / select / failover operations ahead of
	// mu (lock order is strictly switchMu -> mu).
	switchMu sync.Mutex
	mu       sync.Mutex

	dir           string
	switcher      *localworkspace.AntigravityCredentialSwitcher
	cooldown      *QuotaCooldownTracker
	envFn         func() map[string]string
	probeFn       func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool)
	fetchUserInfo func(context.Context, string) (AntigravityUserInfo, error)
	now           func() time.Time
	logger        *slog.Logger
	onChange      func(AntigravityVaultSnapshot)

	accounts []storedAntigravityVaultAccount
	active   storedAntigravityActiveCache
	// memCreds holds raw credential bytes only when dir == "" (in-memory tests).
	memCreds map[string][]byte
}

// NewAntigravityVault initializes a host-local native Antigravity Account Vault.
func NewAntigravityVault(opts AntigravityVaultOptions) (*AntigravityVault, error) {
	switcher := opts.Switcher
	if switcher == nil {
		switcher = NewAntigravityAccountSwitcher(AntigravityAccountSwitcherOptions{
			Cooldown: opts.Cooldown,
			Logger:   opts.Logger,
		})
	}
	probeFn := opts.Probe
	if probeFn == nil {
		probeFn = localworkspace.AntigravityCredentialProbe
	}
	fetchUserInfo := opts.FetchUserInfo
	if fetchUserInfo == nil {
		fetchUserInfo = defaultFetchAntigravityUserInfo
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	v := &AntigravityVault{
		dir:           strings.TrimSpace(opts.Dir),
		switcher:      switcher,
		cooldown:      opts.Cooldown,
		envFn:         opts.Environment,
		probeFn:       probeFn,
		fetchUserInfo: fetchUserInfo,
		now:           nowFn,
		logger:        opts.Logger,
		onChange:      opts.OnChange,
		accounts:      []storedAntigravityVaultAccount{},
		memCreds:      make(map[string][]byte),
	}
	if v.dir != "" {
		if err := v.loadLocked(); err != nil {
			return nil, err
		}
	}
	return v, nil
}

// SetOnChange registers a callback notified after mutations outside Vault locks.
func (v *AntigravityVault) SetOnChange(fn func(AntigravityVaultSnapshot)) {
	if v == nil {
		return
	}
	v.mu.Lock()
	v.onChange = fn
	v.mu.Unlock()
}

func (v *AntigravityVault) log() *slog.Logger {
	if v != nil && v.logger != nil {
		return v.logger
	}
	return slog.Default()
}

func (v *AntigravityVault) currentTime() time.Time {
	if v != nil && v.now != nil {
		return v.now().UTC()
	}
	return time.Now().UTC()
}

func (v *AntigravityVault) effectiveEnv(env map[string]string) map[string]string {
	if len(env) > 0 {
		return env
	}
	if v != nil && v.envFn != nil {
		if resolved := v.envFn(); len(resolved) > 0 {
			return resolved
		}
	}
	return nil
}

func (v *AntigravityVault) metadataPath() string {
	return filepath.Join(v.dir, antigravityVaultMetadataFilename)
}

func (v *AntigravityVault) credentialsDir() string {
	return filepath.Join(v.dir, antigravityVaultCredentialsDirname)
}

func (v *AntigravityVault) credentialPath(accountID string) (string, error) {
	if !antigravityVaultAccountIDPattern.MatchString(accountID) {
		return "", fmt.Errorf("%w: invalid account id", ErrAntigravityVaultInvalid)
	}
	return filepath.Join(v.credentialsDir(), accountID+".json"), nil
}

func (v *AntigravityVault) loadLocked() error {
	raw, err := privatefs.ReadFile(v.metadataPath(), antigravityVaultMaxMetadataBytes)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read antigravity vault metadata: %w", err)
	}
	var persisted persistedAntigravityVault
	if err := json.Unmarshal(raw, &persisted); err != nil {
		return fmt.Errorf("decode antigravity vault metadata: %w", err)
	}
	v.active = persisted.Active
	v.accounts = make([]storedAntigravityVaultAccount, 0, len(persisted.Accounts))
	for _, acct := range persisted.Accounts {
		if !antigravityVaultAccountIDPattern.MatchString(acct.ID) || strings.TrimSpace(acct.DisplayName) == "" {
			continue
		}
		acct.StorageMode = normalizeAntigravityStorageMode(acct.StorageMode)
		acct.BucketCooldowns = normalizeAntigravityBucketCooldownMap(acct.BucketCooldowns)
		if acct.Priority < 1 || acct.Priority > antigravityVaultMaxPriority {
			acct.Priority = len(v.accounts) + 1
		}
		v.accounts = append(v.accounts, cloneStoredVaultAccount(acct))
	}
	v.sortLocked()
	return nil
}

func (v *AntigravityVault) saveMetadataLocked() error {
	if v.dir == "" {
		return nil
	}
	if err := privatefs.EnsureDir(v.dir); err != nil {
		return fmt.Errorf("prepare antigravity vault directory: %w", err)
	}
	encoded, err := json.MarshalIndent(persistedAntigravityVault{
		Version:  1,
		Active:   v.active,
		Accounts: v.accounts,
	}, "", "  ")
	if err != nil {
		return fmt.Errorf("encode antigravity vault metadata: %w", err)
	}
	encoded = append(encoded, '\n')
	if err := privatefs.WriteFile(v.metadataPath(), encoded, false); err != nil {
		return fmt.Errorf("write antigravity vault metadata: %w", err)
	}
	return nil
}

func (v *AntigravityVault) writeCredentialLocked(accountID string, payload []byte) error {
	if len(payload) == 0 || len(payload) > antigravityVaultMaxCredentialBytes {
		return localworkspace.ErrAntigravityCredentialInvalid
	}
	if !antigravityVaultAccountIDPattern.MatchString(accountID) {
		return fmt.Errorf("%w: invalid account id", ErrAntigravityVaultInvalid)
	}
	if v.dir == "" {
		v.memCreds[accountID] = append([]byte(nil), payload...)
		return nil
	}
	if err := privatefs.EnsureDir(v.dir); err != nil {
		return fmt.Errorf("prepare antigravity vault directory: %w", err)
	}
	if err := privatefs.EnsureDir(v.credentialsDir()); err != nil {
		return fmt.Errorf("prepare antigravity vault credentials directory: %w", err)
	}
	target, err := v.credentialPath(accountID)
	if err != nil {
		return err
	}
	if err := privatefs.WriteFile(target, payload, false); err != nil {
		return errors.New("antigravity vault credential snapshot could not be written")
	}
	return nil
}

func (v *AntigravityVault) readCredentialLocked(accountID string) ([]byte, error) {
	if !antigravityVaultAccountIDPattern.MatchString(accountID) {
		return nil, fmt.Errorf("%w: invalid account id", ErrAntigravityVaultInvalid)
	}
	if v.dir == "" {
		raw, ok := v.memCreds[accountID]
		if !ok || len(raw) == 0 {
			return nil, ErrAntigravityVaultCredentialMissing
		}
		return append([]byte(nil), raw...), nil
	}
	target, err := v.credentialPath(accountID)
	if err != nil {
		return nil, err
	}
	raw, err := privatefs.ReadFile(target, antigravityVaultMaxCredentialBytes)
	if err != nil || len(raw) == 0 {
		return nil, ErrAntigravityVaultCredentialMissing
	}
	return raw, nil
}

func (v *AntigravityVault) deleteCredentialLocked(accountID string) {
	if !antigravityVaultAccountIDPattern.MatchString(accountID) {
		return
	}
	if v.dir == "" {
		delete(v.memCreds, accountID)
		return
	}
	if target, err := v.credentialPath(accountID); err == nil {
		_ = os.Remove(target)
	}
}

func (v *AntigravityVault) sortLocked() {
	sort.Slice(v.accounts, func(i, j int) bool {
		left, right := v.accounts[i], v.accounts[j]
		if left.Priority != right.Priority {
			return left.Priority < right.Priority
		}
		if !left.CreatedAt.Equal(right.CreatedAt) {
			return left.CreatedAt.Before(right.CreatedAt)
		}
		return left.ID < right.ID
	})
}

func (v *AntigravityVault) indexByIDLocked(id string) int {
	trimmed := strings.TrimSpace(id)
	for i := range v.accounts {
		if v.accounts[i].ID == trimmed {
			return i
		}
	}
	return -1
}

// HasEnabledAccounts reports whether the Vault contains at least one enabled
// saved native Antigravity account.
func (v *AntigravityVault) HasEnabledAccounts() bool {
	if v == nil {
		return false
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	for _, acct := range v.accounts {
		if acct.Enabled {
			return true
		}
	}
	return false
}

// SweepExpiredCooldowns clears any expired bucket cooldowns and notifies
// onChange if any account transitioned state.
func (v *AntigravityVault) SweepExpiredCooldowns() bool {
	if v == nil {
		return false
	}
	env := v.effectiveEnv(nil)
	mode, revision, present := v.probeFn(env)
	v.mu.Lock()
	now := v.currentTime()
	changed := v.clearExpiredCooldownsLocked(now)
	var cb func(AntigravityVaultSnapshot)
	var snap AntigravityVaultSnapshot
	if changed {
		_ = v.saveMetadataLocked()
		cb = v.onChange
		if cb != nil {
			snap = v.buildSnapshotLocked(mode, revision, present, nil)
		}
	}
	v.mu.Unlock()
	if changed && cb != nil {
		cb(snap)
	}
	return changed
}

// List returns the current Vault accounts and live active account match using a
// strictly zero-prompt check on macOS Keychain.
func (v *AntigravityVault) List(ctx context.Context, env map[string]string) (AntigravityVaultSnapshot, error) {
	if v == nil {
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultInvalid
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityVaultSnapshot{}, err
	}
	resolvedEnv := v.effectiveEnv(env)
	mode, revision, present := v.probeFn(resolvedEnv)
	mode = normalizeAntigravityStorageMode(mode)

	// On non-Keychain file stores, reading the local token file is zero-prompt
	// and gives exact live identity matching even after external agy logins.
	var liveSummary *localworkspace.AntigravityAccountSummary
	if present && mode != localworkspace.AntigravityStorageKeychain && v.switcher != nil {
		if cred, ok, err := v.switcher.ReadCurrent(ctx, resolvedEnv); err == nil && ok && cred != nil {
			summary := cred.Summary
			liveSummary = &summary
		}
	}

	v.mu.Lock()
	now := v.currentTime()
	changed := v.clearExpiredCooldownsLocked(now)
	if changed {
		_ = v.saveMetadataLocked()
	}
	snap := v.buildSnapshotLocked(mode, revision, present, liveSummary)
	cb := v.onChange
	v.mu.Unlock()
	if changed && cb != nil {
		cb(snap)
	}
	return snap, nil
}

// SaveCurrent reads the currently active native Antigravity login, parses
// identity claims from id_token (with bounded Google OIDC userinfo fallback
// when email or subject is absent), deduplicates against existing Vault
// accounts, and persists the credential snapshot and metadata with 0600 perms.
func (v *AntigravityVault) SaveCurrent(
	ctx context.Context,
	env map[string]string,
	customDisplayName string,
) (AntigravityVaultSnapshot, error) {
	if v == nil || v.switcher == nil {
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultInvalid
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityVaultSnapshot{}, err
	}
	var requestedLabel string
	if strings.TrimSpace(customDisplayName) != "" {
		validated, err := validateVaultDisplayName(customDisplayName)
		if err != nil {
			return AntigravityVaultSnapshot{}, err
		}
		requestedLabel = validated
	}

	v.switchMu.Lock()
	defer v.switchMu.Unlock()

	resolvedEnv := v.effectiveEnv(env)
	cred, present, err := v.switcher.ReadCurrent(ctx, resolvedEnv)
	if err != nil {
		return AntigravityVaultSnapshot{}, err
	}
	if !present || cred == nil {
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultNotSignedIn
	}
	rawBytes := cred.RawBytes()
	rawSummary := cred.Summary
	rawKeyHash := rawSummary.AccountKeyHash
	payloadDigest := rawSummary.PayloadDigest
	summary := rawSummary
	storageMode := normalizeAntigravityStorageMode(cred.StorageMode)

	// Best-effort Google OIDC userinfo fallback when id_token lacks email or sub.
	if (summary.Email == "" || summary.Subject == "") && v.fetchUserInfo != nil {
		if accessToken := localworkspace.AntigravityCredentialAccessToken(rawBytes); accessToken != "" {
			infoCtx, cancel := context.WithTimeout(ctx, antigravityUserInfoTimeout)
			info, infoErr := v.fetchUserInfo(infoCtx, accessToken)
			cancel()
			if infoErr == nil {
				if summary.Subject == "" && strings.TrimSpace(info.Subject) != "" {
					summary.Subject = strings.TrimSpace(info.Subject)
				}
				if summary.Email == "" && strings.TrimSpace(info.Email) != "" {
					summary.Email = strings.TrimSpace(info.Email)
				}
				if summary.DisplayName == "" && strings.TrimSpace(info.Name) != "" {
					summary.DisplayName = strings.TrimSpace(info.Name)
				}
				summary.AccountKeyHash = localworkspace.ComputeAntigravityAccountKeyHash(summary.Subject, summary.Email, rawBytes)
			} else {
				v.log().Debug("antigravity.vault.userinfo_fallback_skipped",
					"account_key_hash", shortVaultDigest(summary.AccountKeyHash),
				)
			}
		}
	}

	probeMode, revision, _ := v.probeFn(resolvedEnv)
	if storageMode == "" {
		storageMode = normalizeAntigravityStorageMode(probeMode)
	}

	v.mu.Lock()
	prevAccounts := cloneStoredVaultAccounts(v.accounts)
	prevActive := v.active
	now := v.currentTime()
	v.clearExpiredCooldownsLocked(now)

	matchIdx := v.findMatchingAccountIndexWithRawLocked(summary, rawKeyHash)
	deduplicated := matchIdx >= 0
	var targetID string
	var prevCredBytes []byte
	var hadPrevCred bool

	if deduplicated {
		existing := &v.accounts[matchIdx]
		targetID = existing.ID
		if existingRaw, readErr := v.readCredentialLocked(targetID); readErr == nil && len(existingRaw) > 0 {
			prevCredBytes = existingRaw
			hadPrevCred = true
		}
		if err := v.writeCredentialLocked(targetID, rawBytes); err != nil {
			v.accounts = prevAccounts
			v.active = prevActive
			v.mu.Unlock()
			return AntigravityVaultSnapshot{}, err
		}
		if summary.Email != "" {
			existing.Email = summary.Email
		}
		if summary.Subject != "" {
			existing.Subject = summary.Subject
		}
		if summary.AuthMethod != "" {
			existing.AuthMethod = summary.AuthMethod
		}
		if canonicalHash := localworkspace.ComputeAntigravityAccountKeyHash(existing.Subject, existing.Email, rawBytes); canonicalHash != "" {
			existing.AccountKeyHash = canonicalHash
		} else if summary.AccountKeyHash != "" {
			existing.AccountKeyHash = summary.AccountKeyHash
		}
		if rawKeyHash != "" {
			existing.RawKeyHash = rawKeyHash
		}
		if payloadDigest != "" {
			existing.PayloadDigest = payloadDigest
		}
		if requestedLabel != "" {
			existing.DisplayName = requestedLabel
		} else if existing.DisplayName == "" {
			existing.DisplayName = defaultVaultDisplayName(summary, len(v.accounts))
		}
		existing.StorageMode = storageMode
		existing.LastRevision = revision
		if existing.Status == SubscriptionProfileStatusAuthExpired {
			existing.Status = SubscriptionProfileStatusReady
			existing.LastError = ""
			reconcileVaultAccountStatusLocked(existing, now)
		}
		existing.UpdatedAt = now
		v.clearConflictingRevisionLocked(targetID, revision)
	} else {
		if len(v.accounts) >= antigravityVaultMaxAccounts {
			v.accounts = prevAccounts
			v.active = prevActive
			v.mu.Unlock()
			return AntigravityVaultSnapshot{}, ErrAntigravityVaultFull
		}
		generatedID, genErr := newAntigravityVaultAccountID()
		if genErr != nil {
			v.accounts = prevAccounts
			v.active = prevActive
			v.mu.Unlock()
			return AntigravityVaultSnapshot{}, genErr
		}
		targetID = generatedID
		if err := v.writeCredentialLocked(targetID, rawBytes); err != nil {
			v.accounts = prevAccounts
			v.active = prevActive
			v.mu.Unlock()
			return AntigravityVaultSnapshot{}, err
		}
		maxPriority := 0
		for _, acct := range v.accounts {
			if acct.Priority > maxPriority {
				maxPriority = acct.Priority
			}
		}
		priority := maxPriority + 1
		if priority > antigravityVaultMaxPriority {
			priority = antigravityVaultMaxPriority
		}
		label := requestedLabel
		if label == "" {
			label = defaultVaultDisplayName(summary, len(v.accounts)+1)
		}
		v.accounts = append(v.accounts, storedAntigravityVaultAccount{
			ID:             targetID,
			Email:          summary.Email,
			DisplayName:    label,
			Subject:        summary.Subject,
			AuthMethod:     summary.AuthMethod,
			AccountKeyHash: summary.AccountKeyHash,
			RawKeyHash:     rawKeyHash,
			PayloadDigest:  payloadDigest,
			StorageMode:    storageMode,
			LastRevision:   revision,
			Priority:       priority,
			Enabled:        true,
			Status:         SubscriptionProfileStatusReady,
			CreatedAt:      now,
			UpdatedAt:      now,
		})
		v.clearConflictingRevisionLocked(targetID, revision)
		v.sortLocked()
	}

	targetIdx := v.indexByIDLocked(targetID)
	targetAcct := v.accounts[targetIdx]
	v.active = storedAntigravityActiveCache{
		Revision:       revision,
		AccountID:      targetID,
		Email:          targetAcct.Email,
		DisplayName:    v.displayNameByIDLocked(targetID, summary.DisplayName),
		Subject:        targetAcct.Subject,
		AuthMethod:     targetAcct.AuthMethod,
		AccountKeyHash: targetAcct.AccountKeyHash,
		RawKeyHash:     targetAcct.RawKeyHash,
		PayloadDigest:  targetAcct.PayloadDigest,
		StorageMode:    storageMode,
	}
	if err := v.saveMetadataLocked(); err != nil {
		v.accounts = prevAccounts
		v.active = prevActive
		if !deduplicated {
			v.deleteCredentialLocked(targetID)
		} else if hadPrevCred {
			_ = v.writeCredentialLocked(targetID, prevCredBytes)
		}
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, err
	}
	snapSummary := summary
	if targetAcct.Email != "" {
		snapSummary.Email = targetAcct.Email
	}
	if targetAcct.Subject != "" {
		snapSummary.Subject = targetAcct.Subject
	}
	if targetAcct.AccountKeyHash != "" {
		snapSummary.AccountKeyHash = targetAcct.AccountKeyHash
	}
	snap := v.buildSnapshotLocked(storageMode, revision, true, &snapSummary)
	snap.TargetAccountID = targetID
	snap.Deduplicated = &deduplicated
	cb := v.onChange
	v.mu.Unlock()

	v.log().Info("antigravity.vault.saved",
		"account_id", targetID,
		"deduplicated", deduplicated,
		"storage_mode", string(storageMode),
		"account_key_hash", shortVaultDigest(targetAcct.AccountKeyHash),
	)
	if cb != nil {
		cb(snap)
	}
	return snap, nil
}

// Select writes the selected Vault account into the native OS Keychain or file
// store via AntigravityCredentialSwitcher's serialized CAS switcher, verifies
// read-back, evicts parked agy acp residents, clears stale cooldowns, and
// returns the refreshed secret-free snapshot.
func (v *AntigravityVault) Select(
	ctx context.Context,
	env map[string]string,
	accountID string,
	expectedRevision string,
) (AntigravityVaultSnapshot, error) {
	if v == nil || v.switcher == nil {
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultInvalid
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityVaultSnapshot{}, err
	}
	targetID := strings.TrimSpace(accountID)
	if !antigravityVaultAccountIDPattern.MatchString(targetID) {
		return AntigravityVaultSnapshot{}, fmt.Errorf("%w: invalid account id", ErrAntigravityVaultInvalid)
	}

	v.switchMu.Lock()
	defer v.switchMu.Unlock()

	return v.selectUnderSwitchLock(ctx, env, targetID, expectedRevision)
}

func (v *AntigravityVault) selectUnderSwitchLock(
	ctx context.Context,
	env map[string]string,
	targetID string,
	expectedRevision string,
) (AntigravityVaultSnapshot, error) {
	resolvedEnv := v.effectiveEnv(env)

	v.mu.Lock()
	idx := v.indexByIDLocked(targetID)
	if idx < 0 {
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultNotFound
	}
	targetMeta := cloneStoredVaultAccount(v.accounts[idx])
	outgoingID := v.active.AccountID
	var outgoingMeta *storedAntigravityVaultAccount
	if outgoingID != "" && outgoingID != targetID {
		if outIdx := v.indexByIDLocked(outgoingID); outIdx >= 0 {
			copied := cloneStoredVaultAccount(v.accounts[outIdx])
			outgoingMeta = &copied
		}
	}
	targetPayload, err := v.readCredentialLocked(targetID)
	v.mu.Unlock()
	if err != nil {
		return AntigravityVaultSnapshot{}, err
	}

	// Best-effort snapshot refresh of the outgoing active account before
	// overwriting the native store so any refreshed OAuth access tokens survive.
	if outgoingMeta != nil {
		if currentCred, present, readErr := v.switcher.ReadCurrent(ctx, resolvedEnv); readErr == nil && present && currentCred != nil {
			if storedAccountMatchesSummary(*outgoingMeta, currentCred.Summary) {
				v.mu.Lock()
				if writeErr := v.writeCredentialLocked(outgoingMeta.ID, currentCred.RawBytes()); writeErr == nil {
					if outIdx := v.indexByIDLocked(outgoingMeta.ID); outIdx >= 0 {
						if currentCred.Summary.PayloadDigest != "" {
							v.accounts[outIdx].PayloadDigest = currentCred.Summary.PayloadDigest
						}
						if v.accounts[outIdx].RawKeyHash == "" && currentCred.Summary.AccountKeyHash != "" {
							v.accounts[outIdx].RawKeyHash = currentCred.Summary.AccountKeyHash
						}
					}
				}
				v.mu.Unlock()
			}
		}
	}

	switchResult, switchErr := v.switcher.Switch(ctx, localworkspace.AntigravityCredentialSwitchRequest{
		Environment:      resolvedEnv,
		TargetPayload:    targetPayload,
		ExpectedRevision: strings.TrimSpace(expectedRevision),
	})
	if switchErr != nil && !switchResult.Changed {
		return AntigravityVaultSnapshot{}, switchErr
	}

	storageMode := normalizeAntigravityStorageMode(switchResult.StorageMode)
	revision := strings.TrimSpace(switchResult.Revision)
	if revision == "" {
		var probedMode localworkspace.AntigravityCredentialStorageMode
		probedMode, revision, _ = v.probeFn(resolvedEnv)
		if storageMode == "" {
			storageMode = normalizeAntigravityStorageMode(probedMode)
		}
	}

	v.mu.Lock()
	now := v.currentTime()
	v.clearExpiredCooldownsLocked(now)
	if curIdx := v.indexByIDLocked(targetID); curIdx >= 0 {
		acct := &v.accounts[curIdx]
		acct.StorageMode = storageMode
		acct.LastRevision = revision
		if switchResult.Account.Email != "" && acct.Email == "" {
			acct.Email = switchResult.Account.Email
		}
		if switchResult.Account.Subject != "" && acct.Subject == "" {
			acct.Subject = switchResult.Account.Subject
		}
		if switchResult.Account.AccountKeyHash != "" {
			acct.RawKeyHash = switchResult.Account.AccountKeyHash
		}
		if switchResult.Account.PayloadDigest != "" {
			acct.PayloadDigest = switchResult.Account.PayloadDigest
		}
		if canonicalHash := localworkspace.ComputeAntigravityAccountKeyHash(acct.Subject, acct.Email, targetPayload); canonicalHash != "" {
			acct.AccountKeyHash = canonicalHash
		} else if acct.AccountKeyHash == "" && switchResult.Account.AccountKeyHash != "" {
			acct.AccountKeyHash = switchResult.Account.AccountKeyHash
		}
		acct.UpdatedAt = now
		v.clearConflictingRevisionLocked(targetID, revision)
		targetMeta = cloneStoredVaultAccount(*acct)
	}
	v.active = storedAntigravityActiveCache{
		Revision:       revision,
		AccountID:      targetID,
		Email:          firstNonEmptyVaultString(targetMeta.Email, switchResult.Account.Email),
		DisplayName:    firstNonEmptyVaultString(targetMeta.DisplayName, switchResult.Account.DisplayName),
		Subject:        firstNonEmptyVaultString(targetMeta.Subject, switchResult.Account.Subject),
		AuthMethod:     firstNonEmptyVaultString(targetMeta.AuthMethod, switchResult.Account.AuthMethod),
		AccountKeyHash: firstNonEmptyVaultString(targetMeta.AccountKeyHash, switchResult.Account.AccountKeyHash),
		RawKeyHash:     firstNonEmptyVaultString(targetMeta.RawKeyHash, switchResult.Account.AccountKeyHash),
		PayloadDigest:  firstNonEmptyVaultString(targetMeta.PayloadDigest, switchResult.Account.PayloadDigest),
		StorageMode:    storageMode,
	}
	saveErr := v.saveMetadataLocked()
	summary := switchResult.Account
	if summary.Email == "" {
		summary.Email = targetMeta.Email
	}
	if summary.Subject == "" {
		summary.Subject = targetMeta.Subject
	}
	if targetMeta.AccountKeyHash != "" {
		summary.AccountKeyHash = targetMeta.AccountKeyHash
	}
	snap := v.buildSnapshotLocked(storageMode, revision, true, &summary)
	changed := switchResult.Changed
	invalidatedOK := switchResult.InvalidatedOK
	snap.TargetAccountID = targetID
	snap.Changed = &changed
	snap.InvalidatedOK = &invalidatedOK
	cb := v.onChange
	v.mu.Unlock()

	if saveErr != nil {
		return AntigravityVaultSnapshot{}, saveErr
	}
	v.log().Info("antigravity.vault.selected",
		"account_id", targetID,
		"changed", changed,
		"storage_mode", string(storageMode),
		"invalidated_ok", invalidatedOK,
		"account_key_hash", shortVaultDigest(targetMeta.AccountKeyHash),
	)
	if cb != nil {
		cb(snap)
	}
	return snap, switchErr
}

// Update renames, re-prioritizes, or enables/disables a saved Vault account.
func (v *AntigravityVault) Update(
	ctx context.Context,
	env map[string]string,
	accountID string,
	patch AntigravityVaultUpdateInput,
) (AntigravityVaultSnapshot, error) {
	if v == nil {
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultInvalid
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityVaultSnapshot{}, err
	}
	if patch.DisplayName == nil && patch.Priority == nil && patch.Enabled == nil {
		return AntigravityVaultSnapshot{}, fmt.Errorf("%w: at least one field must be provided", ErrAntigravityVaultInvalid)
	}
	targetID := strings.TrimSpace(accountID)
	if !antigravityVaultAccountIDPattern.MatchString(targetID) {
		return AntigravityVaultSnapshot{}, fmt.Errorf("%w: invalid account id", ErrAntigravityVaultInvalid)
	}

	resolvedEnv := v.effectiveEnv(env)
	mode, revision, present := v.probeFn(resolvedEnv)
	mode = normalizeAntigravityStorageMode(mode)

	v.mu.Lock()
	now := v.currentTime()
	v.clearExpiredCooldownsLocked(now)
	idx := v.indexByIDLocked(targetID)
	if idx < 0 {
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultNotFound
	}
	updated := cloneStoredVaultAccount(v.accounts[idx])
	if patch.DisplayName != nil {
		cleanName, err := validateVaultDisplayName(*patch.DisplayName)
		if err != nil {
			v.mu.Unlock()
			return AntigravityVaultSnapshot{}, err
		}
		updated.DisplayName = cleanName
	}
	if patch.Priority != nil {
		if *patch.Priority < 1 || *patch.Priority > antigravityVaultMaxPriority {
			v.mu.Unlock()
			return AntigravityVaultSnapshot{}, fmt.Errorf("%w: priority must be between 1 and %d", ErrAntigravityVaultInvalid, antigravityVaultMaxPriority)
		}
		updated.Priority = *patch.Priority
	}
	if patch.Enabled != nil {
		updated.Enabled = *patch.Enabled
		if !updated.Enabled {
			updated.Status = SubscriptionProfileStatusDisabled
			updated.CooldownUntil = nil
		} else if updated.Status == SubscriptionProfileStatusDisabled {
			updated.Status = SubscriptionProfileStatusReady
			reconcileVaultAccountStatusLocked(&updated, now)
		}
	}
	updated.UpdatedAt = now
	prev := cloneStoredVaultAccount(v.accounts[idx])
	prevActive := v.active
	v.accounts[idx] = updated
	if v.active.AccountID == targetID {
		v.active.DisplayName = updated.DisplayName
	}
	v.sortLocked()
	if err := v.saveMetadataLocked(); err != nil {
		if rollbackIdx := v.indexByIDLocked(targetID); rollbackIdx >= 0 {
			v.accounts[rollbackIdx] = prev
			v.sortLocked()
		}
		v.active = prevActive
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, err
	}
	snap := v.buildSnapshotLocked(mode, revision, present, nil)
	snap.TargetAccountID = targetID
	cb := v.onChange
	v.mu.Unlock()

	if cb != nil {
		cb(snap)
	}
	return snap, nil
}

// Reorder atomically assigns failover priorities 1..N matching accountIDs.
func (v *AntigravityVault) Reorder(
	ctx context.Context,
	env map[string]string,
	accountIDs []string,
) (AntigravityVaultSnapshot, error) {
	if v == nil {
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultInvalid
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityVaultSnapshot{}, err
	}
	if len(accountIDs) == 0 || len(accountIDs) > antigravityVaultMaxAccounts {
		return AntigravityVaultSnapshot{}, fmt.Errorf("%w: account_ids must contain 1-%d items", ErrAntigravityVaultInvalid, antigravityVaultMaxAccounts)
	}
	seen := make(map[string]int, len(accountIDs))
	cleaned := make([]string, 0, len(accountIDs))
	for i, rawID := range accountIDs {
		id := strings.TrimSpace(rawID)
		if !antigravityVaultAccountIDPattern.MatchString(id) {
			return AntigravityVaultSnapshot{}, fmt.Errorf("%w: invalid account id", ErrAntigravityVaultInvalid)
		}
		if _, dup := seen[id]; dup {
			return AntigravityVaultSnapshot{}, fmt.Errorf("%w: duplicate account id", ErrAntigravityVaultInvalid)
		}
		seen[id] = i + 1
		cleaned = append(cleaned, id)
	}

	resolvedEnv := v.effectiveEnv(env)
	mode, revision, present := v.probeFn(resolvedEnv)
	mode = normalizeAntigravityStorageMode(mode)

	v.mu.Lock()
	now := v.currentTime()
	v.clearExpiredCooldownsLocked(now)
	if len(cleaned) != len(v.accounts) {
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, fmt.Errorf("%w: account_ids must include every saved account", ErrAntigravityVaultInvalid)
	}
	for _, id := range cleaned {
		if v.indexByIDLocked(id) < 0 {
			v.mu.Unlock()
			return AntigravityVaultSnapshot{}, ErrAntigravityVaultNotFound
		}
	}
	previous := make([]storedAntigravityVaultAccount, len(v.accounts))
	for i := range v.accounts {
		previous[i] = cloneStoredVaultAccount(v.accounts[i])
		v.accounts[i].Priority = seen[v.accounts[i].ID]
		v.accounts[i].UpdatedAt = now
	}
	v.sortLocked()
	if err := v.saveMetadataLocked(); err != nil {
		v.accounts = previous
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, err
	}
	snap := v.buildSnapshotLocked(mode, revision, present, nil)
	cb := v.onChange
	v.mu.Unlock()

	if cb != nil {
		cb(snap)
	}
	return snap, nil
}

// Remove deletes a non-active saved account and its private credential file.
// Deleting the currently active account is refused with
// ErrAntigravityVaultAccountActive until another account is selected.
func (v *AntigravityVault) Remove(
	ctx context.Context,
	env map[string]string,
	accountID string,
) (AntigravityVaultSnapshot, error) {
	if v == nil {
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultInvalid
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityVaultSnapshot{}, err
	}
	targetID := strings.TrimSpace(accountID)
	if !antigravityVaultAccountIDPattern.MatchString(targetID) {
		return AntigravityVaultSnapshot{}, fmt.Errorf("%w: invalid account id", ErrAntigravityVaultInvalid)
	}

	v.switchMu.Lock()
	defer v.switchMu.Unlock()

	resolvedEnv := v.effectiveEnv(env)
	mode, revision, present := v.probeFn(resolvedEnv)
	mode = normalizeAntigravityStorageMode(mode)

	var liveSummary *localworkspace.AntigravityAccountSummary
	if present && mode != localworkspace.AntigravityStorageKeychain && v.switcher != nil {
		if cred, ok, err := v.switcher.ReadCurrent(ctx, resolvedEnv); err == nil && ok && cred != nil {
			summary := cred.Summary
			liveSummary = &summary
		}
	}

	v.mu.Lock()
	now := v.currentTime()
	v.clearExpiredCooldownsLocked(now)
	idx := v.indexByIDLocked(targetID)
	if idx < 0 {
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultNotFound
	}
	activeID, _ := v.resolveActiveLocked(mode, revision, present, liveSummary)
	if activeID == targetID {
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultAccountActive
	}
	previous := append([]storedAntigravityVaultAccount(nil), v.accounts...)
	v.accounts = append(v.accounts[:idx], v.accounts[idx+1:]...)
	if err := v.saveMetadataLocked(); err != nil {
		v.accounts = previous
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, err
	}
	v.deleteCredentialLocked(targetID)
	snap := v.buildSnapshotLocked(mode, revision, present, liveSummary)
	snap.TargetAccountID = targetID
	cb := v.onChange
	v.mu.Unlock()

	v.log().Info("antigravity.vault.removed", "account_id", targetID)
	if cb != nil {
		cb(snap)
	}
	return snap, nil
}

// ResetCooldown clears all bucket cooldowns and auth_expired status on
// accountID so it immediately re-enters failover rotation.
func (v *AntigravityVault) ResetCooldown(
	ctx context.Context,
	env map[string]string,
	accountID string,
) (AntigravityVaultSnapshot, error) {
	if v == nil {
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultInvalid
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityVaultSnapshot{}, err
	}
	targetID := strings.TrimSpace(accountID)
	if !antigravityVaultAccountIDPattern.MatchString(targetID) {
		return AntigravityVaultSnapshot{}, fmt.Errorf("%w: invalid account id", ErrAntigravityVaultInvalid)
	}

	resolvedEnv := v.effectiveEnv(env)
	mode, revision, present := v.probeFn(resolvedEnv)
	mode = normalizeAntigravityStorageMode(mode)

	v.mu.Lock()
	idx := v.indexByIDLocked(targetID)
	if idx < 0 {
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultNotFound
	}
	now := v.currentTime()
	prev := cloneStoredVaultAccount(v.accounts[idx])
	acct := &v.accounts[idx]
	acct.CooldownUntil = nil
	acct.BucketCooldowns = nil
	acct.LastError = ""
	if acct.Enabled {
		acct.Status = SubscriptionProfileStatusReady
	} else {
		acct.Status = SubscriptionProfileStatusDisabled
	}
	acct.UpdatedAt = now
	if err := v.saveMetadataLocked(); err != nil {
		v.accounts[idx] = prev
		v.mu.Unlock()
		return AntigravityVaultSnapshot{}, err
	}
	if v.active.AccountID == targetID && v.cooldown != nil {
		v.cooldown.ClearRuntime("antigravity")
	}
	snap := v.buildSnapshotLocked(mode, revision, present, nil)
	snap.TargetAccountID = targetID
	cb := v.onChange
	v.mu.Unlock()

	if cb != nil {
		cb(snap)
	}
	return snap, nil
}

// ActiveOrSelectHealthyForBucket returns the currently active Vault account if
// it is enabled and healthy for bucket; otherwise it invokes
// SwitchAntigravityAfterLimit to automatically switch to the highest-priority
// healthy enabled Vault account for that bucket.
func (v *AntigravityVault) ActiveOrSelectHealthyForBucket(
	ctx context.Context,
	env map[string]string,
	bucket string,
) (account AntigravityVaultAccount, switched bool, ok bool) {
	if v == nil {
		return AntigravityVaultAccount{}, false, false
	}
	resolvedEnv := v.effectiveEnv(env)
	mode, revision, present := v.probeFn(resolvedEnv)
	mode = normalizeAntigravityStorageMode(mode)

	var liveSummary *localworkspace.AntigravityAccountSummary
	if present && mode != localworkspace.AntigravityStorageKeychain && v.switcher != nil {
		if cred, hasCred, err := v.switcher.ReadCurrent(ctx, resolvedEnv); err == nil && hasCred && cred != nil {
			summary := cred.Summary
			liveSummary = &summary
		}
	}

	v.mu.Lock()
	now := v.currentTime()
	if v.clearExpiredCooldownsLocked(now) {
		_ = v.saveMetadataLocked()
	}
	activeID, _ := v.resolveActiveLocked(mode, revision, present, liveSummary)
	if activeID != "" {
		if idx := v.indexByIDLocked(activeID); idx >= 0 {
			acct := v.accounts[idx]
			if acct.Enabled && acct.Status != SubscriptionProfileStatusDisabled && acct.Status != SubscriptionProfileStatusAuthExpired {
				if _, cooling := vaultAccountBucketCooldown(acct, bucket, now); !cooling {
					publicAcct := publicVaultAccount(acct, true)
					v.mu.Unlock()
					return publicAcct, false, true
				}
			}
		}
	}
	v.mu.Unlock()

	var exclude []string
	if activeID != "" {
		exclude = []string{activeID}
	}
	next, didSwitch, err := v.SwitchAntigravityAfterLimit(ctx, resolvedEnv, bucket, exclude...)
	if err != nil || !didSwitch {
		return AntigravityVaultAccount{}, false, false
	}
	return next, true, true
}

// SwitchAntigravityAfterLimit aligns with Orca's switchAntigravityAfterLimit:
// when the active Antigravity account hits quota on bucket (`gemini`, `3p`, or
// `all`), it selects the next highest-priority enabled Vault account whose
// matching bucket is not in cooldown, writes its credential snapshot via the
// serialized CAS switcher, verifies read-back, and evicts parked agy residents.
func (v *AntigravityVault) SwitchAntigravityAfterLimit(
	ctx context.Context,
	env map[string]string,
	bucket string,
	excludeIDs ...string,
) (AntigravityVaultAccount, bool, error) {
	if v == nil || v.switcher == nil {
		return AntigravityVaultAccount{}, false, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityVaultAccount{}, false, err
	}

	v.switchMu.Lock()
	defer v.switchMu.Unlock()

	excluded := make(map[string]struct{}, len(excludeIDs))
	for _, id := range excludeIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			excluded[trimmed] = struct{}{}
		}
	}

	v.mu.Lock()
	now := v.currentTime()
	if v.clearExpiredCooldownsLocked(now) {
		_ = v.saveMetadataLocked()
	}
	candidateID := ""
	for _, acct := range v.accounts {
		if !acct.Enabled || acct.Status == SubscriptionProfileStatusDisabled || acct.Status == SubscriptionProfileStatusAuthExpired {
			continue
		}
		if _, skip := excluded[acct.ID]; skip {
			continue
		}
		if _, cooling := vaultAccountBucketCooldown(acct, bucket, now); cooling {
			continue
		}
		candidateID = acct.ID
		break
	}
	v.mu.Unlock()

	if candidateID == "" {
		return AntigravityVaultAccount{}, false, nil
	}

	snap, err := v.selectUnderSwitchLock(ctx, env, candidateID, "")
	if err != nil && snap.TargetAccountID == "" {
		return AntigravityVaultAccount{}, false, err
	}
	for _, acct := range snap.Accounts {
		if acct.ID == candidateID {
			return acct, true, err
		}
	}
	return AntigravityVaultAccount{}, false, err
}

// MarkRateLimitedForBucket records a bucketed quota cooldown (`gemini`, `3p`,
// or `all`) on accountID and reports whether another enabled Vault account
// remains healthy for that same bucket.
func (v *AntigravityVault) MarkRateLimitedForBucket(
	accountID, bucket string,
	resetsAt time.Time,
	rawError string,
) (AntigravityVaultAccount, bool, error) {
	if v == nil {
		return AntigravityVaultAccount{}, false, ErrAntigravityVaultInvalid
	}
	env := v.effectiveEnv(nil)
	mode, revision, present := v.probeFn(env)
	mode = normalizeAntigravityStorageMode(mode)

	v.mu.Lock()
	now := v.currentTime()
	v.clearExpiredCooldownsLocked(now)
	idx := v.indexByIDLocked(accountID)
	if idx < 0 {
		v.mu.Unlock()
		return AntigravityVaultAccount{}, false, ErrAntigravityVaultNotFound
	}
	resetsUTC := clampQuotaReset(resetsAt, now)
	normBucket := normalizeQuotaBucket("antigravity", bucket)
	prev := cloneStoredVaultAccount(v.accounts[idx])
	acct := &v.accounts[idx]
	if acct.BucketCooldowns == nil {
		acct.BucketCooldowns = make(map[string]time.Time, 2)
	}
	if existing, ok := acct.BucketCooldowns[normBucket]; !ok || resetsUTC.After(existing) {
		acct.BucketCooldowns[normBucket] = resetsUTC
	}
	acct.Usage.WindowResetAt = &resetsUTC
	acct.LastError = truncateFailureDetail(normalizeFailureDetailText(redactHomePaths(rawError)), maxFailureDetailRunes)
	acct.UpdatedAt = now
	reconcileVaultAccountStatusLocked(acct, now)

	fallback := v.hasHealthyCandidateForBucketLocked(normBucket, now, acct.ID)
	if err := v.saveMetadataLocked(); err != nil {
		v.accounts[idx] = prev
		v.mu.Unlock()
		return AntigravityVaultAccount{}, false, err
	}
	activeID, _ := v.resolveActiveLocked(mode, revision, present, nil)
	updated := publicVaultAccount(*acct, acct.ID == activeID)
	cb := v.onChange
	var snap AntigravityVaultSnapshot
	if cb != nil {
		snap = v.buildSnapshotLocked(mode, revision, present, nil)
	}
	v.mu.Unlock()
	if cb != nil {
		cb(snap)
	}
	return updated, fallback, nil
}

// MarkAuthExpired transitions accountID to auth_expired and reports whether
// another enabled Vault account remains available.
func (v *AntigravityVault) MarkAuthExpired(accountID, rawError string) (AntigravityVaultAccount, bool, error) {
	if v == nil {
		return AntigravityVaultAccount{}, false, ErrAntigravityVaultInvalid
	}
	env := v.effectiveEnv(nil)
	mode, revision, present := v.probeFn(env)
	mode = normalizeAntigravityStorageMode(mode)

	v.mu.Lock()
	now := v.currentTime()
	v.clearExpiredCooldownsLocked(now)
	idx := v.indexByIDLocked(accountID)
	if idx < 0 {
		v.mu.Unlock()
		return AntigravityVaultAccount{}, false, ErrAntigravityVaultNotFound
	}
	prev := cloneStoredVaultAccount(v.accounts[idx])
	acct := &v.accounts[idx]
	acct.Status = SubscriptionProfileStatusAuthExpired
	acct.CooldownUntil = nil
	acct.BucketCooldowns = nil
	acct.LastError = truncateFailureDetail(normalizeFailureDetailText(redactHomePaths(rawError)), maxFailureDetailRunes)
	acct.UpdatedAt = now

	fallback := v.hasHealthyCandidateForBucketLocked(AntigravityQuotaBucketAll, now, acct.ID)
	if err := v.saveMetadataLocked(); err != nil {
		v.accounts[idx] = prev
		v.mu.Unlock()
		return AntigravityVaultAccount{}, false, err
	}
	activeID, _ := v.resolveActiveLocked(mode, revision, present, nil)
	updated := publicVaultAccount(*acct, acct.ID == activeID)
	cb := v.onChange
	var snap AntigravityVaultSnapshot
	if cb != nil {
		snap = v.buildSnapshotLocked(mode, revision, present, nil)
	}
	v.mu.Unlock()
	if cb != nil {
		cb(snap)
	}
	return updated, fallback, nil
}

// RecordUsage records token/request usage for a completed Antigravity run on
// accountID.
func (v *AntigravityVault) RecordUsage(accountID string, usageByModel map[string]native.TokenCount) (AntigravityVaultAccount, error) {
	if v == nil {
		return AntigravityVaultAccount{}, ErrAntigravityVaultInvalid
	}
	var delta SubscriptionUsageDelta
	delta.Requests = 1
	for _, counts := range usageByModel {
		if counts.Input > 0 {
			delta.InputTokens += counts.Input
		}
		if counts.Output > 0 {
			delta.OutputTokens += counts.Output
		}
		if counts.CacheRead > 0 {
			delta.CacheReadTokens += counts.CacheRead
		}
	}
	v.mu.Lock()
	idx := v.indexByIDLocked(accountID)
	if idx < 0 {
		v.mu.Unlock()
		return AntigravityVaultAccount{}, ErrAntigravityVaultNotFound
	}
	now := v.currentTime()
	prev := cloneStoredVaultAccount(v.accounts[idx])
	acct := &v.accounts[idx]
	acct.Usage.InputTokens += delta.InputTokens
	acct.Usage.OutputTokens += delta.OutputTokens
	acct.Usage.CacheReadTokens += delta.CacheReadTokens
	acct.Usage.Requests += delta.Requests
	acct.Usage.UpdatedAt = &now
	acct.UpdatedAt = now
	if err := v.saveMetadataLocked(); err != nil {
		v.accounts[idx] = prev
		v.mu.Unlock()
		return AntigravityVaultAccount{}, err
	}
	updated := publicVaultAccount(*acct, v.active.AccountID == acct.ID)
	v.mu.Unlock()
	return updated, nil
}

// EarliestResetForBucket returns the soonest active cooldown reset timestamp
// for bucket across all enabled Vault accounts.
func (v *AntigravityVault) EarliestResetForBucket(bucket string) (*time.Time, bool) {
	if v == nil {
		return nil, false
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	now := v.currentTime()
	if v.clearExpiredCooldownsLocked(now) {
		_ = v.saveMetadataLocked()
	}
	var earliest *time.Time
	for _, acct := range v.accounts {
		if !acct.Enabled {
			continue
		}
		resetAt, cooling := vaultAccountBucketCooldown(acct, bucket, now)
		if !cooling || resetAt == nil {
			continue
		}
		if earliest == nil || resetAt.Before(*earliest) {
			copied := resetAt.UTC()
			earliest = &copied
		}
	}
	return earliest, earliest != nil
}

func (v *AntigravityVault) hasHealthyCandidateForBucketLocked(bucket string, now time.Time, excludeID string) bool {
	for _, acct := range v.accounts {
		if acct.ID == excludeID || !acct.Enabled || acct.Status == SubscriptionProfileStatusDisabled || acct.Status == SubscriptionProfileStatusAuthExpired {
			continue
		}
		if _, cooling := vaultAccountBucketCooldown(acct, bucket, now); cooling {
			continue
		}
		return true
	}
	return false
}

func (v *AntigravityVault) clearExpiredCooldownsLocked(now time.Time) bool {
	changed := false
	for i := range v.accounts {
		if reconcileVaultAccountStatusLocked(&v.accounts[i], now) {
			v.accounts[i].UpdatedAt = now
			changed = true
		}
	}
	return changed
}

func (v *AntigravityVault) resolveActiveLocked(
	mode localworkspace.AntigravityCredentialStorageMode,
	revision string,
	present bool,
	liveSummary *localworkspace.AntigravityAccountSummary,
) (activeAccountID string, current AntigravityVaultCurrentAccount) {
	current = AntigravityVaultCurrentAccount{
		Present:     present,
		Saved:       false,
		StorageMode: normalizeAntigravityStorageMode(mode),
		Revision:    revision,
	}
	if !present {
		return "", current
	}
	fillFromAccount := func(acct storedAntigravityVaultAccount) (string, AntigravityVaultCurrentAccount) {
		current.Saved = true
		current.AccountID = acct.ID
		current.DisplayName = acct.DisplayName
		if current.Email == "" {
			current.Email = acct.Email
		}
		if current.Subject == "" {
			current.Subject = acct.Subject
		}
		if current.AuthMethod == "" {
			current.AuthMethod = acct.AuthMethod
		}
		if acct.AccountKeyHash != "" {
			current.AccountKeyHash = acct.AccountKeyHash
		}
		return acct.ID, current
	}

	if liveSummary != nil {
		current.Email = liveSummary.Email
		current.DisplayName = liveSummary.DisplayName
		current.Subject = liveSummary.Subject
		current.AuthMethod = liveSummary.AuthMethod
		current.AccountKeyHash = liveSummary.AccountKeyHash
		if idx := v.findMatchingAccountIndexLocked(*liveSummary); idx >= 0 {
			return fillFromAccount(v.accounts[idx])
		}
		// Fall back to persisted active revision / account LastRevision when an
		// OIDC-enriched account lacks RawKeyHash/PayloadDigest (for example
		// metadata saved before raw fingerprints were recorded) and the live
		// summary does not contradict the matched account.
		if revision != "" && v.active.Revision == revision && v.active.AccountID != "" {
			if idx := v.indexByIDLocked(v.active.AccountID); idx >= 0 {
				acct := v.accounts[idx]
				if summaryCompatibleWithStoredAccount(acct, *liveSummary) {
					return fillFromAccount(acct)
				}
			}
		}
		if revision != "" {
			for _, acct := range v.accounts {
				if acct.LastRevision == revision && summaryCompatibleWithStoredAccount(acct, *liveSummary) {
					return fillFromAccount(acct)
				}
			}
		}
		return "", current
	}

	// Zero-prompt macOS Keychain matching via persisted active_account_id,
	// stable revision fingerprint, and write payload digest linkage.
	if revision != "" && v.active.Revision == revision && v.active.AccountID != "" {
		if idx := v.indexByIDLocked(v.active.AccountID); idx >= 0 {
			acct := v.accounts[idx]
			if v.active.PayloadDigest == "" || acct.PayloadDigest == "" || v.active.PayloadDigest == acct.PayloadDigest {
				current.Email = v.active.Email
				current.DisplayName = v.active.DisplayName
				current.Subject = v.active.Subject
				current.AuthMethod = v.active.AuthMethod
				current.AccountKeyHash = v.active.AccountKeyHash
				return fillFromAccount(acct)
			}
		}
	}
	if revision != "" {
		for _, acct := range v.accounts {
			if acct.LastRevision == revision {
				return fillFromAccount(acct)
			}
		}
	}
	if revision != "" && v.active.Revision == revision {
		current.Email = v.active.Email
		current.DisplayName = v.active.DisplayName
		current.Subject = v.active.Subject
		current.AuthMethod = v.active.AuthMethod
		current.AccountKeyHash = v.active.AccountKeyHash
	}
	return "", current
}

func (v *AntigravityVault) clearConflictingRevisionLocked(activeID, revision string) {
	if revision == "" {
		return
	}
	for i := range v.accounts {
		if v.accounts[i].ID != activeID && v.accounts[i].LastRevision == revision {
			v.accounts[i].LastRevision = ""
		}
	}
}

func (v *AntigravityVault) buildSnapshotLocked(
	mode localworkspace.AntigravityCredentialStorageMode,
	revision string,
	present bool,
	liveSummary *localworkspace.AntigravityAccountSummary,
) AntigravityVaultSnapshot {
	normMode := normalizeAntigravityStorageMode(mode)
	activeID, current := v.resolveActiveLocked(normMode, revision, present, liveSummary)
	accounts := make([]AntigravityVaultAccount, 0, len(v.accounts))
	for _, acct := range v.accounts {
		accounts = append(accounts, publicVaultAccount(acct, acct.ID == activeID))
	}
	return AntigravityVaultSnapshot{
		StorageMode:    normMode,
		Revision:       revision,
		CurrentAccount: current,
		Accounts:       accounts,
	}
}

func (v *AntigravityVault) findMatchingAccountIndexLocked(summary localworkspace.AntigravityAccountSummary) int {
	return v.findMatchingAccountIndexWithRawLocked(summary, "")
}

func (v *AntigravityVault) findMatchingAccountIndexWithRawLocked(summary localworkspace.AntigravityAccountSummary, rawKeyHash string) int {
	if summary.Subject != "" {
		for i, acct := range v.accounts {
			if acct.Subject != "" && acct.Subject == summary.Subject {
				return i
			}
		}
	}
	if summary.Email != "" {
		for i, acct := range v.accounts {
			if acct.Email != "" && strings.EqualFold(acct.Email, summary.Email) &&
				(acct.Subject == "" || summary.Subject == "" || acct.Subject == summary.Subject) {
				return i
			}
		}
	}
	if summary.AccountKeyHash != "" {
		for i, acct := range v.accounts {
			if acct.AccountKeyHash != "" && acct.AccountKeyHash == summary.AccountKeyHash &&
				summaryIdentityCompatible(acct, summary) {
				return i
			}
		}
		for i, acct := range v.accounts {
			if acct.RawKeyHash != "" && acct.RawKeyHash == summary.AccountKeyHash &&
				summaryIdentityCompatible(acct, summary) {
				return i
			}
		}
	}
	if rawKeyHash != "" && rawKeyHash != summary.AccountKeyHash {
		for i, acct := range v.accounts {
			if ((acct.RawKeyHash != "" && acct.RawKeyHash == rawKeyHash) ||
				(acct.AccountKeyHash != "" && acct.AccountKeyHash == rawKeyHash)) &&
				summaryIdentityCompatible(acct, summary) {
				return i
			}
		}
	}
	if summary.PayloadDigest != "" {
		for i, acct := range v.accounts {
			if acct.PayloadDigest != "" && acct.PayloadDigest == summary.PayloadDigest &&
				summaryIdentityCompatible(acct, summary) {
				return i
			}
		}
	}
	return -1
}

func summaryIdentityCompatible(acct storedAntigravityVaultAccount, summary localworkspace.AntigravityAccountSummary) bool {
	if acct.Subject != "" && summary.Subject != "" && acct.Subject != summary.Subject {
		return false
	}
	if acct.Email != "" && summary.Email != "" && !strings.EqualFold(acct.Email, summary.Email) {
		return false
	}
	return true
}

func summaryCompatibleWithStoredAccount(acct storedAntigravityVaultAccount, summary localworkspace.AntigravityAccountSummary) bool {
	if !summaryIdentityCompatible(acct, summary) {
		return false
	}
	if acct.RawKeyHash != "" && summary.AccountKeyHash != "" &&
		acct.RawKeyHash != summary.AccountKeyHash &&
		acct.AccountKeyHash != summary.AccountKeyHash {
		return false
	}
	if acct.PayloadDigest != "" && summary.PayloadDigest != "" &&
		acct.PayloadDigest != summary.PayloadDigest &&
		acct.RawKeyHash == "" {
		return false
	}
	return true
}

func (v *AntigravityVault) displayNameByIDLocked(id, fallback string) string {
	if idx := v.indexByIDLocked(id); idx >= 0 && v.accounts[idx].DisplayName != "" {
		return v.accounts[idx].DisplayName
	}
	return fallback
}

func storedAccountMatchesSummary(acct storedAntigravityVaultAccount, summary localworkspace.AntigravityAccountSummary) bool {
	if acct.Subject != "" && summary.Subject != "" {
		return acct.Subject == summary.Subject
	}
	if acct.Email != "" && summary.Email != "" {
		return strings.EqualFold(acct.Email, summary.Email)
	}
	if summary.AccountKeyHash != "" {
		if acct.AccountKeyHash != "" && acct.AccountKeyHash == summary.AccountKeyHash {
			return true
		}
		if acct.RawKeyHash != "" && acct.RawKeyHash == summary.AccountKeyHash {
			return true
		}
	}
	if acct.PayloadDigest != "" && summary.PayloadDigest != "" && acct.PayloadDigest == summary.PayloadDigest {
		return true
	}
	return false
}

func reconcileVaultAccountStatusLocked(acct *storedAntigravityVaultAccount, now time.Time) bool {
	proxy := SubscriptionProfile{
		Runtime:         "antigravity",
		Enabled:         acct.Enabled,
		Status:          acct.Status,
		CooldownUntil:   acct.CooldownUntil,
		BucketCooldowns: acct.BucketCooldowns,
		LastError:       acct.LastError,
	}
	changed := reconcileAntigravityProfileStatusLocked(&proxy, now)
	acct.Status = proxy.Status
	acct.CooldownUntil = proxy.CooldownUntil
	acct.BucketCooldowns = proxy.BucketCooldowns
	acct.LastError = proxy.LastError
	return changed
}

func vaultAccountBucketCooldown(acct storedAntigravityVaultAccount, bucket string, now time.Time) (*time.Time, bool) {
	proxy := SubscriptionProfile{
		Runtime:         "antigravity",
		Enabled:         acct.Enabled,
		Status:          acct.Status,
		CooldownUntil:   acct.CooldownUntil,
		BucketCooldowns: acct.BucketCooldowns,
	}
	return profileBucketCooldown(proxy, bucket, now)
}

func publicVaultAccount(src storedAntigravityVaultAccount, isActive bool) AntigravityVaultAccount {
	dst := AntigravityVaultAccount{
		ID:             src.ID,
		Email:          src.Email,
		DisplayName:    src.DisplayName,
		Subject:        src.Subject,
		AuthMethod:     src.AuthMethod,
		AccountKeyHash: src.AccountKeyHash,
		IsActive:       isActive,
		StorageMode:    normalizeAntigravityStorageMode(src.StorageMode),
		Priority:       src.Priority,
		Enabled:        src.Enabled,
		Status:         src.Status,
		LastError:      src.LastError,
		Usage:          src.Usage,
		CreatedAt:      src.CreatedAt.UTC(),
		UpdatedAt:      src.UpdatedAt.UTC(),
	}
	if src.CooldownUntil != nil {
		t := src.CooldownUntil.UTC()
		dst.CooldownUntil = &t
	}
	if len(src.BucketCooldowns) > 0 {
		dst.BucketCooldowns = make(map[string]time.Time, len(src.BucketCooldowns))
		for bucket, until := range src.BucketCooldowns {
			dst.BucketCooldowns[bucket] = until.UTC()
		}
	}
	if src.Usage.WindowResetAt != nil {
		t := src.Usage.WindowResetAt.UTC()
		dst.Usage.WindowResetAt = &t
	}
	if src.Usage.UpdatedAt != nil {
		t := src.Usage.UpdatedAt.UTC()
		dst.Usage.UpdatedAt = &t
	}
	return dst
}

func cloneStoredVaultAccounts(src []storedAntigravityVaultAccount) []storedAntigravityVaultAccount {
	out := make([]storedAntigravityVaultAccount, len(src))
	for i := range src {
		out[i] = cloneStoredVaultAccount(src[i])
	}
	return out
}

func cloneStoredVaultAccount(src storedAntigravityVaultAccount) storedAntigravityVaultAccount {
	dst := src
	if src.CooldownUntil != nil {
		t := src.CooldownUntil.UTC()
		dst.CooldownUntil = &t
	}
	if len(src.BucketCooldowns) > 0 {
		dst.BucketCooldowns = maps.Clone(src.BucketCooldowns)
	}
	if src.Usage.WindowResetAt != nil {
		t := src.Usage.WindowResetAt.UTC()
		dst.Usage.WindowResetAt = &t
	}
	if src.Usage.UpdatedAt != nil {
		t := src.Usage.UpdatedAt.UTC()
		dst.Usage.UpdatedAt = &t
	}
	return dst
}

func normalizeAntigravityStorageMode(mode localworkspace.AntigravityCredentialStorageMode) localworkspace.AntigravityCredentialStorageMode {
	switch mode {
	case localworkspace.AntigravityStorageKeychain,
		localworkspace.AntigravityStorageSecretService,
		localworkspace.AntigravityStorageFileStore,
		localworkspace.AntigravityStorageIsolatedHome:
		return mode
	default:
		return localworkspace.AntigravityStorageFileStore
	}
}

func normalizeAntigravityBucketCooldownMap(raw map[string]time.Time) map[string]time.Time {
	if len(raw) == 0 {
		return nil
	}
	out := make(map[string]time.Time, len(raw))
	for bucket, until := range raw {
		if until.IsZero() {
			continue
		}
		out[normalizeQuotaBucket("antigravity", bucket)] = until.UTC()
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func validateVaultDisplayName(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > antigravityVaultMaxDisplayName {
		return "", fmt.Errorf("%w: display_name must be 1-%d characters", ErrAntigravityVaultInvalid, antigravityVaultMaxDisplayName)
	}
	if strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", fmt.Errorf("%w: display_name must be single-line", ErrAntigravityVaultInvalid)
	}
	return trimmed, nil
}

func defaultVaultDisplayName(summary localworkspace.AntigravityAccountSummary, ordinal int) string {
	for _, candidate := range []string{summary.DisplayName, summary.Email} {
		trimmed := strings.TrimSpace(candidate)
		if trimmed != "" && !strings.ContainsAny(trimmed, "\r\n\x00") {
			if utf8.RuneCountInString(trimmed) > antigravityVaultMaxDisplayName {
				runes := []rune(trimmed)
				return string(runes[:antigravityVaultMaxDisplayName])
			}
			return trimmed
		}
	}
	if ordinal < 1 {
		ordinal = 1
	}
	return fmt.Sprintf("Antigravity Account %d", ordinal)
}

func newAntigravityVaultAccountID() (string, error) {
	var raw [12]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return "agvacct_" + hex.EncodeToString(raw[:]), nil
}

func firstNonEmptyVaultString(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func shortVaultDigest(digest string) string {
	if len(digest) > 12 {
		return digest[:12]
	}
	return digest
}

func defaultFetchAntigravityUserInfo(ctx context.Context, accessToken string) (AntigravityUserInfo, error) {
	if strings.TrimSpace(accessToken) == "" {
		return AntigravityUserInfo{}, errors.New("missing access token")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, antigravityUserInfoEndpoint, nil)
	if err != nil {
		return AntigravityUserInfo{}, errors.New("failed to prepare userinfo request")
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/json")

	client := &http.Client{
		Timeout: antigravityUserInfoTimeout,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return AntigravityUserInfo{}, errors.New("userinfo request failed")
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return AntigravityUserInfo{}, fmt.Errorf("userinfo returned HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, antigravityUserInfoMaxBodyBytes))
	if err != nil {
		return AntigravityUserInfo{}, errors.New("userinfo response could not be read")
	}
	var payload struct {
		Sub   string `json:"sub"`
		Email string `json:"email"`
		Name  string `json:"name"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return AntigravityUserInfo{}, errors.New("userinfo response was invalid")
	}
	return AntigravityUserInfo{
		Subject: strings.TrimSpace(payload.Sub),
		Email:   strings.TrimSpace(payload.Email),
		Name:    strings.TrimSpace(payload.Name),
	}, nil
}
