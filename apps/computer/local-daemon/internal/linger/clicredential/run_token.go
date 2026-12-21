package clicredential

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	// RunTokenPrefix identifies short-lived server-signed TeamHub Run Tokens.
	RunTokenPrefix = "th_run_"

	runTokenExchangePath        = "/internal/v1/agent-run-tokens/exchange"
	defaultRunTokenExchangeWait = 15 * time.Second
	maxRunTokenResponseBytes    = 16 * 1024
)

var (
	// ErrRunTokenExchangeFailed reports that TeamHub rejected or could not
	// complete a th_agent_* -> th_run_* Run Token exchange.
	ErrRunTokenExchangeFailed = errors.New("TeamHub Run Token exchange failed")

	runTokenPattern = regexp.MustCompile(`^th_run_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$`)
)

// RunTokenRequest names the execution context a Local Computer Daemon requests
// a short-lived server-signed Run Token for.
type RunTokenRequest struct {
	TenantID    string
	AgentID     string
	RunID       string
	ContextKind string
	ContextID   string
	PolicyMode  string
}

// IssuedRunToken holds the short-lived server-signed th_run_* token and its
// TeamHub CLI profile metadata. It never exposes the Daemon's bootstrap
// th_agent_* credential or private storage path.
type IssuedRunToken struct {
	CommunicationStandard bool   `json:"-"`
	CommunicationGrant    string `json:"-"`
	AccessToken           string
	RunID                 string
	ContextKind           string
	ContextID             string
	PolicyMode            string
	ExternalNonOwner      bool
	ExpiresAt             time.Time
	Profile               Profile
}

// RunTokenExchanger exchanges a Daemon-private bootstrap th_agent_* credential
// for a short-lived th_run_* Run Token.
type RunTokenExchanger func(ctx context.Context, profile Profile, bootstrapToken string, req RunTokenRequest) (IssuedRunToken, error)

// ValidRunToken reports whether token matches the syntactic shape of a
// server-signed th_run_* Run Token.
func ValidRunToken(token string) bool {
	return len(token) <= maxCredentialBytes && runTokenPattern.MatchString(token)
}

// ExchangeRunToken reads the Agent's Daemon-private bootstrap th_agent_*
// credential in memory and exchanges it with TeamHub for a short-lived
// th_run_* Run Token bound to the Run's authoritative context, policy mode,
// and external taint. The bootstrap credential path is never returned to
// workspace callers.
func (s *Store) ExchangeRunToken(ctx context.Context, req RunTokenRequest) (IssuedRunToken, error) {
	if s == nil {
		return IssuedRunToken{}, ErrNotInstalled
	}
	if err := validateRunTokenRequest(req); err != nil {
		return IssuedRunToken{}, err
	}
	profile, bootstrapToken, err := s.readBootstrapCredential(req.TenantID, req.AgentID)
	if err != nil {
		return IssuedRunToken{}, err
	}
	s.mu.Lock()
	exchanger := s.runTokenExchanger
	client := s.httpClient
	s.mu.Unlock()
	if exchanger != nil {
		issued, err := exchanger(ctx, profile, bootstrapToken, req)
		if err != nil {
			return IssuedRunToken{}, err
		}
		if !ValidRunToken(issued.AccessToken) {
			return IssuedRunToken{}, fmt.Errorf("%w: invalid Run Token format", ErrRunTokenExchangeFailed)
		}
		if issued.Profile == (Profile{}) {
			issued.Profile = profile
		}
		return issued, nil
	}
	return exchangeRunTokenHTTP(ctx, client, profile, bootstrapToken, req)
}

func (s *Store) readBootstrapCredential(tenantID, agentID string) (Profile, string, error) {
	installation, err := s.Lookup(tenantID, agentID)
	if err != nil {
		return Profile{}, "", err
	}
	raw, err := privatefs.ReadFile(installation.CredentialPath, maxCredentialBytes)
	if err != nil {
		return Profile{}, "", fmt.Errorf("read TeamHub CLI bootstrap credential: %w", err)
	}
	token := strings.TrimSpace(string(raw))
	if !tokenPattern.MatchString(token) {
		return Profile{}, "", errors.New("TeamHub CLI bootstrap credential is invalid")
	}
	return installation.Profile, token, nil
}

func exchangeRunTokenHTTP(
	ctx context.Context,
	client *http.Client,
	profile Profile,
	bootstrapToken string,
	req RunTokenRequest,
) (IssuedRunToken, error) {
	if client == nil {
		client = &http.Client{Timeout: defaultRunTokenExchangeWait}
	}
	payload, err := json.Marshal(struct {
		RunID       string `json:"run_id"`
		ContextKind string `json:"context_kind,omitempty"`
		ContextID   string `json:"context_id,omitempty"`
		PolicyMode  string `json:"policy_mode,omitempty"`
	}{
		RunID:       req.RunID,
		ContextKind: req.ContextKind,
		ContextID:   req.ContextID,
		PolicyMode:  req.PolicyMode,
	})
	if err != nil {
		return IssuedRunToken{}, err
	}
	endpoint := strings.TrimRight(profile.URL, "/") + runTokenExchangePath
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return IssuedRunToken{}, fmt.Errorf("%w: build request", ErrRunTokenExchangeFailed)
	}
	httpReq.Header.Set("Authorization", "Bearer "+bootstrapToken)
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if req.ContextKind == "room" && req.PolicyMode == "default" {
		httpReq.Header.Set("X-TeamHub-Run-Communication", "v1")
	}
	httpReq.Header.Set("X-TeamHub-Expected-Tenant-Id", profile.TenantID)
	httpReq.Header.Set("X-TeamHub-Expected-Agent-Id", profile.AgentID)

	resp, err := client.Do(httpReq)
	if err != nil {
		// Never leak the request or authorization header in network errors.
		return IssuedRunToken{}, fmt.Errorf("%w: transport error", ErrRunTokenExchangeFailed)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return IssuedRunToken{}, fmt.Errorf("%w (HTTP %d)", ErrRunTokenExchangeFailed, resp.StatusCode)
	}
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxRunTokenResponseBytes+1))
	if err != nil || len(rawBody) > maxRunTokenResponseBytes {
		return IssuedRunToken{}, fmt.Errorf("%w: unreadable response", ErrRunTokenExchangeFailed)
	}
	var decoded struct {
		AccessToken      string    `json:"access_token"`
		RunID            string    `json:"run_id"`
		AgentID          string    `json:"agent_id"`
		TenantID         string    `json:"tenant_id"`
		ContextKind      string    `json:"context_kind"`
		ContextID        string    `json:"context_id"`
		PolicyMode       string    `json:"policy_mode"`
		ExternalNonOwner bool      `json:"external_non_owner"`
		ExpiresAt        time.Time `json:"expires_at"`
	}
	if err := json.Unmarshal(rawBody, &decoded); err != nil {
		return IssuedRunToken{}, fmt.Errorf("%w: invalid response payload", ErrRunTokenExchangeFailed)
	}
	if !ValidRunToken(decoded.AccessToken) {
		return IssuedRunToken{}, fmt.Errorf("%w: server did not return a signed Run Token", ErrRunTokenExchangeFailed)
	}
	if decoded.TenantID != "" && decoded.TenantID != profile.TenantID {
		return IssuedRunToken{}, fmt.Errorf("%w: tenant mismatch", ErrRunTokenExchangeFailed)
	}
	if decoded.AgentID != "" && decoded.AgentID != profile.AgentID {
		return IssuedRunToken{}, fmt.Errorf("%w: agent mismatch", ErrRunTokenExchangeFailed)
	}
	runID := decoded.RunID
	if runID == "" {
		runID = req.RunID
	}
	contextKind := decoded.ContextKind
	if contextKind == "" {
		contextKind = req.ContextKind
	}
	contextID := decoded.ContextID
	if contextID == "" {
		contextID = req.ContextID
	}
	policyMode := decoded.PolicyMode
	if policyMode == "" {
		policyMode = req.PolicyMode
	}
	var grant string
	versions, grants := resp.Header.Values("X-TeamHub-Run-Communication"), resp.Header.Values("X-TeamHub-Run-Grant")
	if len(versions) == 1 && versions[0] == "v1" && len(grants) == 1 && len(grants[0]) <= 2048 &&
		(strings.HasPrefix(grants[0], "standard.") || strings.HasPrefix(grants[0], "review.")) &&
		decoded.RunID == req.RunID && decoded.ContextKind == req.ContextKind && decoded.ContextID == req.ContextID &&
		decoded.PolicyMode == req.PolicyMode && decoded.TenantID == req.TenantID && decoded.AgentID == req.AgentID {
		grant = grants[0]
	}
	return IssuedRunToken{
		CommunicationGrant: grant, CommunicationStandard: strings.HasPrefix(grant, "standard."),
		AccessToken:      decoded.AccessToken,
		RunID:            runID,
		ContextKind:      contextKind,
		ContextID:        contextID,
		PolicyMode:       policyMode,
		ExternalNonOwner: decoded.ExternalNonOwner,
		ExpiresAt:        decoded.ExpiresAt,
		Profile:          profile,
	}, nil
}

func validateRunTokenRequest(req RunTokenRequest) error {
	if !idPattern.MatchString(req.TenantID) || !idPattern.MatchString(req.AgentID) {
		return errors.New("TeamHub CLI credential identity is invalid")
	}
	if !idPattern.MatchString(req.RunID) {
		return errors.New("TeamHub CLI Run identifier is invalid")
	}
	switch req.ContextKind {
	case "room", "task", "document", "look_around":
	default:
		return errors.New("TeamHub CLI Run context kind is invalid")
	}
	if !idPattern.MatchString(req.ContextID) {
		return errors.New("TeamHub CLI Run context identifier is invalid")
	}
	switch req.PolicyMode {
	case "", "default", "read_only_sweep":
	default:
		return errors.New("TeamHub CLI Run policy mode is invalid")
	}
	return nil
}
