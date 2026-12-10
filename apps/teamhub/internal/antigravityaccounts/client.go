// Package antigravityaccounts fetches read-only Antigravity account status
// from a Local Computer Daemon via Node Services. Raw credentials are never
// read from OS Keychain or transmitted over the wire.
package antigravityaccounts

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
)

const (
	defaultHTTPTimeout = 20 * time.Second
	maxBodyBytes       = 256 * 1024
)

var (
	// ErrInvalid indicates a malformed read-only Antigravity inspection request.
	ErrInvalid = errors.New("antigravity accounts request is invalid")
	// ErrUnavailable indicates the Node Services bridge for Antigravity
	// account inspection is not configured.
	ErrUnavailable = errors.New("antigravity accounts bridge is unavailable")
)

// Request identifies the Computer Owner and Local Computer whose read-only
// Antigravity status should be inspected.
type Request struct {
	TenantID     string
	OwnerActorID string
	ComputerID   string
}

// CurrentAccount holds strictly secret-free metadata describing the active
// Antigravity login on the host Computer.
type CurrentAccount struct {
	Present     bool
	AccountID   string
	Email       string
	DisplayName string
	Subject     string
	AuthMethod  string
	StorageMode string
}

// QuotaBucket holds read-only utilization and reset timing for one Antigravity
// model quota bucket (e.g. gemini-5h, 3p-weekly).
type QuotaBucket struct {
	ID          string
	Bucket      string
	Window      string
	UsedPercent int
	ResetsAt    *time.Time
}

// Account holds strictly secret-free read-only metadata for one Orca-managed
// Antigravity account on the host Computer.
type Account struct {
	ID           string
	Email        string
	DisplayName  string
	Subject      string
	AuthMethod   string
	IsActive     bool
	IsSelected   *bool
	QuotaBuckets []QuotaBucket
	CreatedAt    *time.Time
	UpdatedAt    *time.Time
}

// Snapshot is the strictly secret-free read-only Antigravity status returned
// by the Local Computer Daemon.
type Snapshot struct {
	Source         string
	OrcaInstalled  bool
	StorageMode    string
	CurrentAccount CurrentAccount
	Accounts       []Account
}

// Error captures a structured HTTP error returned by Node Services or the
// Local Computer Daemon when inspecting Antigravity status.
type Error struct {
	StatusCode int
	Code       string
	Message    string
	Retryable  bool
}

// Error formats the structured upstream error message.
func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	if strings.TrimSpace(e.Message) != "" {
		return e.Message
	}
	return fmt.Sprintf("antigravity status inspection failed (%s)", e.Code)
}

// Caller invokes one owner-authorized read-only Antigravity status RPC against
// a Local Computer via Node Services.
type Caller func(ctx context.Context, req Request) (Snapshot, error)

type nodeServicesRequest struct {
	Action string `json:"action"`
}

type wireCurrentAccount struct {
	Present     bool   `json:"present"`
	AccountID   string `json:"account_id,omitempty"`
	Email       string `json:"email,omitempty"`
	DisplayName string `json:"display_name,omitempty"`
	Subject     string `json:"subject,omitempty"`
	AuthMethod  string `json:"auth_method,omitempty"`
	StorageMode string `json:"storage_mode"`
}

type wireQuotaBucket struct {
	ID          string `json:"id"`
	Bucket      string `json:"bucket"`
	Window      string `json:"window"`
	UsedPercent int    `json:"used_percent"`
	ResetsAt    string `json:"resets_at,omitempty"`
}

type wireAccount struct {
	ID           string            `json:"id"`
	Email        string            `json:"email,omitempty"`
	DisplayName  string            `json:"display_name"`
	Subject      string            `json:"subject,omitempty"`
	AuthMethod   string            `json:"auth_method,omitempty"`
	IsActive     bool              `json:"is_active"`
	IsSelected   *bool             `json:"is_selected,omitempty"`
	QuotaBuckets []wireQuotaBucket `json:"quota_buckets,omitempty"`
	CreatedAt    string            `json:"created_at,omitempty"`
	UpdatedAt    string            `json:"updated_at,omitempty"`
}

type wireSnapshot struct {
	Source         string             `json:"source"`
	OrcaInstalled  bool               `json:"orca_installed"`
	StorageMode    string             `json:"storage_mode"`
	CurrentAccount wireCurrentAccount `json:"current_account"`
	Accounts       []wireAccount      `json:"accounts"`
}

type nodeServicesResponse struct {
	Action   string       `json:"action"`
	Snapshot wireSnapshot `json:"snapshot"`
}

type nodeServicesErrorBody struct {
	Error struct {
		Code      string `json:"code"`
		Message   string `json:"message"`
		Retryable bool   `json:"retryable"`
	} `json:"error"`
}

// NewHTTPCaller creates a Caller targeting Node Services' internal read-only
// antigravity-vault:execute route.
func NewHTTPCaller(
	nodeServicesURL, internalToken string,
	httpClient *http.Client,
	logger *slog.Logger,
) Caller {
	baseURL := strings.TrimRight(strings.TrimSpace(nodeServicesURL), "/")
	token := strings.TrimSpace(internalToken)
	if httpClient == nil {
		httpClient = &http.Client{Timeout: defaultHTTPTimeout}
	}
	if logger == nil {
		logger = slog.Default()
	}
	return func(ctx context.Context, req Request) (Snapshot, error) {
		if strings.TrimSpace(req.TenantID) == "" || strings.TrimSpace(req.OwnerActorID) == "" || strings.TrimSpace(req.ComputerID) == "" {
			return Snapshot{}, ErrInvalid
		}
		if baseURL == "" || token == "" {
			return Snapshot{}, ErrUnavailable
		}
		payload, err := json.Marshal(nodeServicesRequest{Action: "list"})
		if err != nil {
			return Snapshot{}, fmt.Errorf("encode antigravity accounts request: %w", err)
		}

		endpoint := fmt.Sprintf(
			"%s/v1/tenants/%s/owners/%s/local-computers/%s/antigravity-vault:execute",
			baseURL,
			url.PathEscape(req.TenantID),
			url.PathEscape(req.OwnerActorID),
			url.PathEscape(req.ComputerID),
		)
		callCtx, cancel := context.WithTimeout(ctx, defaultHTTPTimeout)
		defer cancel()

		httpReq, err := http.NewRequestWithContext(callCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return Snapshot{}, fmt.Errorf("create antigravity accounts request: %w", err)
		}
		httpReq.Header.Set("Authorization", "Bearer "+token)
		httpReq.Header.Set("Content-Type", "application/json")
		httpReq.Header.Set("Accept", "application/json")

		resp, err := httpClient.Do(httpReq)
		if err != nil {
			logger.Warn("antigravity_accounts.node_services_unreachable",
				"computer_id", req.ComputerID,
				"error", err,
			)
			return Snapshot{}, &Error{
				StatusCode: http.StatusServiceUnavailable,
				Code:       "ANTIGRAVITY_VAULT_UNAVAILABLE",
				Message:    "Local Computer bridge is temporarily unavailable.",
				Retryable:  true,
			}
		}
		defer func() { _ = resp.Body.Close() }()

		rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes+1))
		if readErr != nil {
			return Snapshot{}, fmt.Errorf("read antigravity accounts response: %w", readErr)
		}
		if len(rawBody) > maxBodyBytes {
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return Snapshot{}, fmt.Errorf("antigravity accounts response exceeded %d bytes", maxBodyBytes)
			}
			rawBody = rawBody[:maxBodyBytes]
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			var parsed nodeServicesResponse
			if err := json.Unmarshal(rawBody, &parsed); err != nil {
				return Snapshot{}, fmt.Errorf("decode antigravity accounts response: %w", err)
			}
			return snapshotFromWire(parsed.Snapshot), nil
		}

		var errBody nodeServicesErrorBody
		_ = json.Unmarshal(rawBody, &errBody)
		code := strings.ToUpper(strings.TrimSpace(errBody.Error.Code))
		if code == "" {
			code = "ANTIGRAVITY_VAULT_FAILED"
		}
		message := strings.TrimSpace(errBody.Error.Message)
		if message == "" {
			message = http.StatusText(resp.StatusCode)
		}
		return Snapshot{}, &Error{
			StatusCode: resp.StatusCode,
			Code:       code,
			Message:    message,
			Retryable:  errBody.Error.Retryable,
		}
	}
}

func snapshotFromWire(src wireSnapshot) Snapshot {
	accounts := make([]Account, 0, len(src.Accounts))
	for _, item := range src.Accounts {
		acct := Account{
			ID:          strings.TrimSpace(item.ID),
			Email:       strings.TrimSpace(item.Email),
			DisplayName: strings.TrimSpace(item.DisplayName),
			Subject:     strings.TrimSpace(item.Subject),
			AuthMethod:  strings.TrimSpace(item.AuthMethod),
			IsActive:    item.IsActive,
			IsSelected:  item.IsSelected,
			CreatedAt:   parseOptionalRFC3339(item.CreatedAt),
			UpdatedAt:   parseOptionalRFC3339(item.UpdatedAt),
		}
		if len(item.QuotaBuckets) > 0 {
			buckets := make([]QuotaBucket, 0, len(item.QuotaBuckets))
			for _, b := range item.QuotaBuckets {
				used := b.UsedPercent
				if used < 0 {
					used = 0
				}
				if used > 100 {
					used = 100
				}
				buckets = append(buckets, QuotaBucket{
					ID:          strings.TrimSpace(b.ID),
					Bucket:      strings.TrimSpace(b.Bucket),
					Window:      strings.TrimSpace(b.Window),
					UsedPercent: used,
					ResetsAt:    parseOptionalRFC3339(b.ResetsAt),
				})
			}
			acct.QuotaBuckets = buckets
		}
		accounts = append(accounts, acct)
	}
	return Snapshot{
		Source:        strings.TrimSpace(src.Source),
		OrcaInstalled: src.OrcaInstalled,
		StorageMode:   strings.TrimSpace(src.StorageMode),
		CurrentAccount: CurrentAccount{
			Present:     src.CurrentAccount.Present,
			AccountID:   strings.TrimSpace(src.CurrentAccount.AccountID),
			Email:       strings.TrimSpace(src.CurrentAccount.Email),
			DisplayName: strings.TrimSpace(src.CurrentAccount.DisplayName),
			Subject:     strings.TrimSpace(src.CurrentAccount.Subject),
			AuthMethod:  strings.TrimSpace(src.CurrentAccount.AuthMethod),
			StorageMode: strings.TrimSpace(src.CurrentAccount.StorageMode),
		},
		Accounts: accounts,
	}
}

func parseOptionalRFC3339(raw string) *time.Time {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	parsed, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		return nil
	}
	utc := parsed.UTC()
	return &utc
}
