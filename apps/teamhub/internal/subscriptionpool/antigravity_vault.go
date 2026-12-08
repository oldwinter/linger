package subscriptionpool

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	defaultAntigravityVaultHTTPTimeout = 20 * time.Second
	maxAntigravityVaultBodyBytes       = 256 * 1024
)

// ErrAntigravityVaultUnavailable indicates the Node Services bridge for native
// Antigravity Account Vault commands is not configured.
var ErrAntigravityVaultUnavailable = errors.New("native antigravity account vault bridge is unavailable")

// AntigravityVaultRequest describes one Computer-Owner-authorized native
// Antigravity Account Vault command forwarded to the Local Computer Daemon.
type AntigravityVaultRequest struct {
	TenantID         string
	OwnerActorID     string
	ComputerID       string
	Action           string
	AccountID        string
	DisplayName      string
	Priority         *int
	Enabled          *bool
	AccountIDs       []string
	ExpectedRevision string
}

// AntigravityVaultCurrentAccount holds strictly secret-free active native
// Antigravity login metadata returned by the Daemon.
type AntigravityVaultCurrentAccount struct {
	Present        bool   `json:"present"`
	Saved          bool   `json:"saved"`
	AccountID      string `json:"account_id,omitempty"`
	Email          string `json:"email,omitempty"`
	DisplayName    string `json:"display_name,omitempty"`
	Subject        string `json:"subject,omitempty"`
	AuthMethod     string `json:"auth_method,omitempty"`
	AccountKeyHash string `json:"account_key_hash,omitempty"`
	StorageMode    string `json:"storage_mode"`
	Revision       string `json:"revision,omitempty"`
}

// AntigravityVaultAccount holds strictly secret-free metadata for one saved
// account in the host Computer's private native Antigravity Account Vault.
type AntigravityVaultAccount struct {
	ID              string
	Email           string
	DisplayName     string
	Subject         string
	AuthMethod      string
	AccountKeyHash  string
	IsActive        bool
	StorageMode     string
	Priority        int
	Enabled         bool
	Status          string
	CooldownUntil   *time.Time
	BucketCooldowns map[string]time.Time
	LastError       string
	Usage           Usage
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// AntigravityVaultSnapshot is the strictly secret-free Vault state returned by
// the Local Computer Daemon.
type AntigravityVaultSnapshot struct {
	StorageMode     string
	Revision        string
	CurrentAccount  AntigravityVaultCurrentAccount
	Accounts        []AntigravityVaultAccount
	Changed         *bool
	Deduplicated    *bool
	TargetAccountID string
	InvalidatedOK   *bool
}

// AntigravityVaultError captures a structured HTTP error returned by Node
// Services or the Local Computer Daemon for an Antigravity Vault command.
type AntigravityVaultError struct {
	StatusCode int
	Code       string
	Message    string
	Retryable  bool
}

func (e *AntigravityVaultError) Error() string {
	if e == nil {
		return ""
	}
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return fmt.Sprintf("antigravity vault failed (%s)", e.Code)
}

// AntigravityVaultCaller invokes one owner-authorized native Antigravity Vault
// RPC against a Local Computer via Node Services.
type AntigravityVaultCaller func(ctx context.Context, req AntigravityVaultRequest) (AntigravityVaultSnapshot, error)

// SetAntigravityVaultCaller registers the TeamHub -> Node Services -> Daemon
// bridge for native Antigravity Account Vault operations.
func (s *Service) SetAntigravityVaultCaller(fn AntigravityVaultCaller) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.antigravityVaultCaller = fn
	s.mu.Unlock()
}

func (s *Service) getAntigravityVaultCaller() AntigravityVaultCaller {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	fn := s.antigravityVaultCaller
	s.mu.RUnlock()
	return fn
}

// ExecuteAntigravityVault runs one owner-authorized native Antigravity Vault
// action on the host Computer, broadcasts realtime invalidations after
// mutations, and wakes Antigravity quota-waiting Tasks when account capacity
// recovers or switches.
func (s *Service) ExecuteAntigravityVault(ctx context.Context, req AntigravityVaultRequest) (AntigravityVaultSnapshot, error) {
	if s == nil || strings.TrimSpace(req.TenantID) == "" || strings.TrimSpace(req.OwnerActorID) == "" || strings.TrimSpace(req.ComputerID) == "" {
		return AntigravityVaultSnapshot{}, ErrInvalid
	}
	caller := s.getAntigravityVaultCaller()
	if caller == nil {
		return AntigravityVaultSnapshot{}, ErrAntigravityVaultUnavailable
	}
	snapshot, err := caller(ctx, req)
	if err != nil {
		return AntigravityVaultSnapshot{}, err
	}
	switch req.Action {
	case "save_current", "select", "update", "reorder", "remove", "reset_cooldown":
		s.invalidateAntigravityVaultBestEffort(ctx, req.TenantID, req.ComputerID)
	}
	switch req.Action {
	case "save_current", "select", "reset_cooldown":
		s.notifyAccountReady(ctx, req.TenantID, "antigravity")
	}
	return snapshot, nil
}

func (s *Service) invalidateAntigravityVaultBestEffort(ctx context.Context, tenantID, computerID string) {
	if s == nil || s.pool == nil {
		return
	}
	queries := store.New(s.pool)
	for _, hint := range []realtime.Invalidation{
		{TenantID: tenantID, Resource: realtime.InvalidateComputers, ID: tenantID},
		{TenantID: tenantID, Resource: realtime.InvalidateLocalModels, ID: computerID},
	} {
		if err := realtime.Invalidate(ctx, queries, hint); err != nil {
			s.log().Warn("antigravity_vault.invalidate_failed",
				"tenant_id", tenantID,
				"computer_id", computerID,
				"resource", hint.Resource,
				"error", err,
			)
		}
	}
}

type nodeServicesAntigravityVaultRequest struct {
	Action           string   `json:"action"`
	AccountID        string   `json:"account_id,omitempty"`
	DisplayName      string   `json:"display_name,omitempty"`
	Priority         *int     `json:"priority,omitempty"`
	Enabled          *bool    `json:"enabled,omitempty"`
	AccountIDs       []string `json:"account_ids,omitempty"`
	ExpectedRevision string   `json:"expected_revision,omitempty"`
}

type wireAntigravityVaultAccount struct {
	ID              string            `json:"id"`
	Email           string            `json:"email,omitempty"`
	DisplayName     string            `json:"display_name"`
	Subject         string            `json:"subject,omitempty"`
	AuthMethod      string            `json:"auth_method,omitempty"`
	AccountKeyHash  string            `json:"account_key_hash"`
	IsActive        bool              `json:"is_active"`
	StorageMode     string            `json:"storage_mode"`
	Priority        int               `json:"priority"`
	Enabled         bool              `json:"enabled"`
	Status          string            `json:"status"`
	CooldownUntil   string            `json:"cooldown_until,omitempty"`
	BucketCooldowns map[string]string `json:"bucket_cooldowns,omitempty"`
	LastError       string            `json:"last_error,omitempty"`
	Usage           wireProfileUsage  `json:"usage"`
	CreatedAt       string            `json:"created_at"`
	UpdatedAt       string            `json:"updated_at"`
}

type wireAntigravityVaultSnapshot struct {
	StorageMode     string                         `json:"storage_mode"`
	Revision        string                         `json:"revision,omitempty"`
	CurrentAccount  AntigravityVaultCurrentAccount `json:"current_account"`
	Accounts        []wireAntigravityVaultAccount  `json:"accounts"`
	Changed         *bool                          `json:"changed,omitempty"`
	Deduplicated    *bool                          `json:"deduplicated,omitempty"`
	TargetAccountID string                         `json:"target_account_id,omitempty"`
	InvalidatedOK   *bool                          `json:"invalidated_ok,omitempty"`
}

type nodeServicesAntigravityVaultResponse struct {
	Action   string                       `json:"action"`
	Snapshot wireAntigravityVaultSnapshot `json:"snapshot"`
}

type nodeServicesAntigravityVaultErrorBody struct {
	Error struct {
		Code      string `json:"code"`
		Message   string `json:"message"`
		Retryable bool   `json:"retryable"`
	} `json:"error"`
}

// NewHTTPAntigravityVaultCaller creates an AntigravityVaultCaller targeting
// Node Services' internal antigravity-vault:execute route.
func NewHTTPAntigravityVaultCaller(
	nodeServicesURL, internalToken string,
	httpClient *http.Client,
	logger *slog.Logger,
) AntigravityVaultCaller {
	baseURL := strings.TrimRight(strings.TrimSpace(nodeServicesURL), "/")
	token := strings.TrimSpace(internalToken)
	if httpClient == nil {
		httpClient = &http.Client{Timeout: defaultAntigravityVaultHTTPTimeout}
	}
	if logger == nil {
		logger = slog.Default()
	}
	return func(ctx context.Context, req AntigravityVaultRequest) (AntigravityVaultSnapshot, error) {
		if baseURL == "" || token == "" {
			return AntigravityVaultSnapshot{}, ErrAntigravityVaultUnavailable
		}
		payload, err := json.Marshal(nodeServicesAntigravityVaultRequest{
			Action:           req.Action,
			AccountID:        strings.TrimSpace(req.AccountID),
			DisplayName:      strings.TrimSpace(req.DisplayName),
			Priority:         req.Priority,
			Enabled:          req.Enabled,
			AccountIDs:       req.AccountIDs,
			ExpectedRevision: strings.TrimSpace(req.ExpectedRevision),
		})
		if err != nil {
			return AntigravityVaultSnapshot{}, fmt.Errorf("encode antigravity vault request: %w", err)
		}

		endpoint := fmt.Sprintf(
			"%s/v1/tenants/%s/owners/%s/local-computers/%s/antigravity-vault:execute",
			baseURL,
			url.PathEscape(req.TenantID),
			url.PathEscape(req.OwnerActorID),
			url.PathEscape(req.ComputerID),
		)
		callCtx, cancel := context.WithTimeout(ctx, defaultAntigravityVaultHTTPTimeout)
		defer cancel()

		httpReq, err := http.NewRequestWithContext(callCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return AntigravityVaultSnapshot{}, fmt.Errorf("create antigravity vault request: %w", err)
		}
		httpReq.Header.Set("Authorization", "Bearer "+token)
		httpReq.Header.Set("Content-Type", "application/json")
		httpReq.Header.Set("Accept", "application/json")

		resp, err := httpClient.Do(httpReq)
		if err != nil {
			logger.Warn("antigravity_vault.node_services_unreachable",
				"computer_id", req.ComputerID,
				"action", req.Action,
				"error", err,
			)
			return AntigravityVaultSnapshot{}, &AntigravityVaultError{
				StatusCode: http.StatusServiceUnavailable,
				Code:       "ANTIGRAVITY_VAULT_UNAVAILABLE",
				Message:    "Local Computer bridge is temporarily unavailable.",
				Retryable:  true,
			}
		}
		defer func() { _ = resp.Body.Close() }()

		rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxAntigravityVaultBodyBytes+1))
		if readErr != nil {
			return AntigravityVaultSnapshot{}, fmt.Errorf("read antigravity vault response: %w", readErr)
		}
		if len(rawBody) > maxAntigravityVaultBodyBytes {
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return AntigravityVaultSnapshot{}, fmt.Errorf("antigravity vault response exceeded %d bytes", maxAntigravityVaultBodyBytes)
			}
			rawBody = rawBody[:maxAntigravityVaultBodyBytes]
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			var parsed nodeServicesAntigravityVaultResponse
			if err := json.Unmarshal(rawBody, &parsed); err != nil {
				return AntigravityVaultSnapshot{}, fmt.Errorf("decode antigravity vault response: %w", err)
			}
			return snapshotFromWire(parsed.Snapshot), nil
		}

		var errBody nodeServicesAntigravityVaultErrorBody
		_ = json.Unmarshal(rawBody, &errBody)
		code := strings.ToUpper(strings.TrimSpace(errBody.Error.Code))
		if code == "" {
			code = "ANTIGRAVITY_VAULT_FAILED"
		}
		message := strings.TrimSpace(errBody.Error.Message)
		if message == "" {
			message = http.StatusText(resp.StatusCode)
		}
		return AntigravityVaultSnapshot{}, &AntigravityVaultError{
			StatusCode: resp.StatusCode,
			Code:       code,
			Message:    message,
			Retryable:  errBody.Error.Retryable,
		}
	}
}

func snapshotFromWire(src wireAntigravityVaultSnapshot) AntigravityVaultSnapshot {
	accounts := make([]AntigravityVaultAccount, 0, len(src.Accounts))
	for _, item := range src.Accounts {
		acct := AntigravityVaultAccount{
			ID:              item.ID,
			Email:           item.Email,
			DisplayName:     item.DisplayName,
			Subject:         item.Subject,
			AuthMethod:      item.AuthMethod,
			AccountKeyHash:  item.AccountKeyHash,
			IsActive:        item.IsActive,
			StorageMode:     item.StorageMode,
			Priority:        item.Priority,
			Enabled:         item.Enabled,
			Status:          item.Status,
			CooldownUntil:   parseOptionalRFC3339(item.CooldownUntil),
			BucketCooldowns: ParseBucketCooldownsStringMap(item.BucketCooldowns),
			LastError:       item.LastError,
			Usage: Usage{
				InputTokens:     item.Usage.InputTokens,
				OutputTokens:    item.Usage.OutputTokens,
				CacheReadTokens: item.Usage.CacheReadTokens,
				Requests:        item.Usage.Requests,
				WindowResetAt:   parseOptionalRFC3339(item.Usage.WindowResetAt),
				UpdatedAt:       parseOptionalRFC3339(item.Usage.UpdatedAt),
			},
		}
		if ts := parseOptionalRFC3339(item.CreatedAt); ts != nil {
			acct.CreatedAt = *ts
		}
		if ts := parseOptionalRFC3339(item.UpdatedAt); ts != nil {
			acct.UpdatedAt = *ts
		}
		accounts = append(accounts, acct)
	}
	return AntigravityVaultSnapshot{
		StorageMode:     src.StorageMode,
		Revision:        src.Revision,
		CurrentAccount:  src.CurrentAccount,
		Accounts:        accounts,
		Changed:         src.Changed,
		Deduplicated:    src.Deduplicated,
		TargetAccountID: src.TargetAccountID,
		InvalidatedOK:   src.InvalidatedOK,
	}
}
