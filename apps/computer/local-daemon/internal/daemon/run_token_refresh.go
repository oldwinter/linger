package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
)

const (
	defaultRunTokenRefreshInterval = 10 * time.Minute
	minRunTokenRefreshInterval     = 5 * time.Second
	maxRunTokenRefreshInterval     = 10 * time.Minute
	runTokenRefreshRetryDelay      = 30 * time.Second
	maxRunTokenRefreshBodyBytes    = 16 * 1024
)

// runTokenRefreshClient performs short-lived Run Token refresh calls to TeamHub
// using the daemon-only durable th_agent_* bootstrap credential. Redirects are
// refused so bootstrap Authorization headers never leave the configured origin.
var runTokenRefreshClient = &http.Client{
	Timeout: 15 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

type runTokenRefreshResponse struct {
	TokenID     string `json:"token_id"`
	AccessToken string `json:"access_token"`
	AgentID     string `json:"agent_id"`
	TenantID    string `json:"tenant_id"`
	RunID       string `json:"run_id"`
	ExpiresAt   string `json:"expires_at"`
}

// fetchRefreshedRunToken exchanges the Agent's daemon-only th_agent_* bootstrap
// credential for a fresh short-lived th_run_* Run Token for an active Run.
func fetchRefreshedRunToken(
	ctx context.Context,
	client *http.Client,
	profile clicredential.Profile,
	bootstrapToken, runID string,
) (token string, expiresAt time.Time, statusCode int, err error) {
	if client == nil {
		client = runTokenRefreshClient
	}
	body, err := json.Marshal(struct {
		RunID string `json:"run_id"`
	}{RunID: runID})
	if err != nil {
		return "", time.Time{}, 0, err
	}
	endpoint := strings.TrimRight(profile.URL, "/") + "/api/agent/v1/run-tokens/refresh"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return "", time.Time{}, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+bootstrapToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return "", time.Time{}, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return "", time.Time{}, resp.StatusCode, fmt.Errorf("TeamHub Run Token refresh failed (HTTP %d)", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxRunTokenRefreshBodyBytes+1))
	if err != nil {
		return "", time.Time{}, resp.StatusCode, err
	}
	if len(raw) > maxRunTokenRefreshBodyBytes {
		return "", time.Time{}, resp.StatusCode, errors.New("TeamHub Run Token refresh response exceeds maximum size")
	}
	var parsed runTokenRefreshResponse
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", time.Time{}, resp.StatusCode, errors.New("TeamHub Run Token refresh response is invalid")
	}
	if !clicredential.ValidateRunToken(parsed.AccessToken) ||
		parsed.RunID != runID ||
		parsed.AgentID != profile.AgentID ||
		parsed.TenantID != profile.TenantID {
		return "", time.Time{}, resp.StatusCode, errors.New("TeamHub Run Token refresh response failed identity verification")
	}
	parsedExpiry, err := time.Parse(time.RFC3339, strings.TrimSpace(parsed.ExpiresAt))
	if err != nil {
		return "", time.Time{}, resp.StatusCode, errors.New("TeamHub Run Token refresh response has invalid expires_at")
	}
	return parsed.AccessToken, parsedExpiry.UTC(), resp.StatusCode, nil
}

func nextRunTokenRefreshDelay(now, expiresAt time.Time) time.Duration {
	if expiresAt.IsZero() {
		return defaultRunTokenRefreshInterval
	}
	remaining := expiresAt.Sub(now)
	if remaining <= 0 {
		return minRunTokenRefreshInterval
	}
	delay := (remaining * 2) / 3
	if delay < minRunTokenRefreshInterval {
		return minRunTokenRefreshInterval
	}
	if delay > maxRunTokenRefreshInterval {
		return maxRunTokenRefreshInterval
	}
	return delay
}

// maybeStartRunTokenRefresh spawns a silent background refresh loop bound to
// the active Operation's lifecycle so long-running Operations seamlessly rotate
// `.teamhub/cli/token` before TTL expiry without exposing th_agent_*. The
// returned stop function cancels the loop and waits for it to exit.
func (d *Daemon) maybeStartRunTokenRefresh(
	operationCtx context.Context,
	workspace, tenantID, agentID string,
	prepared lingercontext.ParsedCLIRunContext,
) func() {
	if d.cliCredentials == nil || prepared.Scope == nil || prepared.RunID == "" || prepared.RunToken == "" {
		return nil
	}
	refreshCtx, cancel := context.WithCancel(operationCtx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		runTokenRefreshLoop(refreshCtx, runTokenRefreshClient, d.cliCredentials, workspace, tenantID, agentID, prepared.RunID, prepared.RunTokenExpiresAt, time.Now)
	}()
	return func() {
		cancel()
		<-done
	}
}

func runTokenRefreshLoop(
	ctx context.Context,
	client *http.Client,
	store *clicredential.Store,
	workspace, tenantID, agentID, runID string,
	expiresAt time.Time,
	now func() time.Time,
) {
	if now == nil {
		now = time.Now
	}
	nextDelay := nextRunTokenRefreshDelay(now(), expiresAt)
	for {
		timer := time.NewTimer(nextDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		bootstrapToken, profile, err := store.BootstrapToken(tenantID, agentID)
		if err != nil {
			if errors.Is(err, clicredential.ErrNotInstalled) {
				return
			}
			slog.Warn("runner.run_token.refresh_bootstrap_read_failed", "agent_id", agentID, "run_id", runID, "error", err)
			nextDelay = runTokenRefreshRetryDelay
			continue
		}
		freshToken, freshExpiry, statusCode, err := fetchRefreshedRunToken(ctx, client, profile, bootstrapToken, runID)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
				slog.Info("runner.run_token.refresh_stopped", "agent_id", agentID, "run_id", runID, "http_status", statusCode)
				return
			}
			slog.Warn("runner.run_token.refresh_failed", "agent_id", agentID, "run_id", runID, "http_status", statusCode, "error", err)
			nextDelay = runTokenRefreshRetryDelay
			continue
		}
		if err := lingercontext.UpdateRunCLIToken(workspace, freshToken); err != nil {
			slog.Warn("runner.run_token.write_failed", "agent_id", agentID, "run_id", runID, "error", err)
			nextDelay = runTokenRefreshRetryDelay
			continue
		}
		nextDelay = nextRunTokenRefreshDelay(now(), freshExpiry)
	}
}
