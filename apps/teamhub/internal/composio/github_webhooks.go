package composio

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// DefaultGitHubManagedWebhookEvents is the curated event set registered when
// LingerX automatically provisions a managed repository webhook via GitHub OAuth.
var DefaultGitHubManagedWebhookEvents = []string{
	"pull_request",
	"pull_request_review",
	"pull_request_review_comment",
	"issue_comment",
	"issues",
	"check_run",
	"check_suite",
	"workflow_run",
	"status",
	"deployment_status",
	"dependabot_alert",
	"code_scanning_alert",
	"secret_scanning_alert",
}

// GitHubRepoWebhook is a minimal representation of a GitHub repository webhook.
type GitHubRepoWebhook struct {
	ID        string
	Active    bool
	Events    []string
	ConfigURL string
}

// CreateGitHubRepoWebhook registers a managed repository webhook through the
// connected GitHub OAuth account via Composio's authenticated proxy.
func (c *Client) CreateGitHubRepoWebhook(
	ctx context.Context,
	connectedAccountID, owner, repo, callbackURL, secret string,
	events []string,
) (GitHubRepoWebhook, error) {
	owner = strings.TrimSpace(owner)
	repo = strings.TrimSpace(repo)
	if owner == "" || repo == "" || strings.TrimSpace(callbackURL) == "" || strings.TrimSpace(secret) == "" {
		return GitHubRepoWebhook{}, errors.New("invalid GitHub webhook provisioning request")
	}
	if len(events) == 0 {
		events = DefaultGitHubManagedWebhookEvents
	}
	payload, err := json.Marshal(map[string]any{
		"name":   "web",
		"active": true,
		"events": events,
		"config": map[string]any{
			"url":          callbackURL,
			"content_type": "json",
			"secret":       secret,
			"insecure_ssl": "0",
		},
	})
	if err != nil {
		return GitHubRepoWebhook{}, err
	}
	var wire struct {
		ID     int64    `json:"id"`
		Active bool     `json:"active"`
		Events []string `json:"events"`
		Config struct {
			URL string `json:"url"`
		} `json:"config"`
	}
	endpoint := "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/hooks"
	if err := c.proxy(ctx, proxyRequest{
		ConnectedAccountID: connectedAccountID,
		Endpoint:           endpoint,
		Method:             http.MethodPost,
		Body:               payload,
	}, &wire, "create GitHub repository webhook"); err != nil {
		return GitHubRepoWebhook{}, err
	}
	if wire.ID <= 0 {
		return GitHubRepoWebhook{}, errors.New("GitHub webhook creation returned no webhook ID")
	}
	return GitHubRepoWebhook{
		ID:        strconv.FormatInt(wire.ID, 10),
		Active:    wire.Active,
		Events:    wire.Events,
		ConfigURL: wire.Config.URL,
	}, nil
}

// ListGitHubRepoWebhooks lists repository webhooks configured on owner/repo
// through the connected GitHub OAuth account via Composio's proxy.
func (c *Client) ListGitHubRepoWebhooks(ctx context.Context, connectedAccountID, owner, repo string) ([]GitHubRepoWebhook, error) {
	owner = strings.TrimSpace(owner)
	repo = strings.TrimSpace(repo)
	if owner == "" || repo == "" {
		return nil, errors.New("invalid GitHub repository scope")
	}
	const (
		perPage  = 100
		maxPages = 5
	)
	var out []GitHubRepoWebhook
	basePath := "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/hooks"
	for page := 1; page <= maxPages; page++ {
		var wire []struct {
			ID     int64    `json:"id"`
			Active bool     `json:"active"`
			Events []string `json:"events"`
			Config struct {
				URL string `json:"url"`
			} `json:"config"`
		}
		endpoint := basePath + "?per_page=" + strconv.Itoa(perPage) + "&page=" + strconv.Itoa(page)
		if err := c.proxy(ctx, proxyRequest{
			ConnectedAccountID: connectedAccountID,
			Endpoint:           endpoint,
			Method:             http.MethodGet,
		}, &wire, "list GitHub repository webhooks"); err != nil {
			return nil, err
		}
		for _, item := range wire {
			if item.ID <= 0 {
				continue
			}
			out = append(out, GitHubRepoWebhook{
				ID:        strconv.FormatInt(item.ID, 10),
				Active:    item.Active,
				Events:    item.Events,
				ConfigURL: strings.TrimSpace(item.Config.URL),
			})
		}
		if len(wire) < perPage {
			break
		}
	}
	return out, nil
}

// DeleteGitHubRepoWebhook removes a managed GitHub repository webhook.
// Only a provider-confirmed HTTP 404/410 is treated as already removed so a
// missing Composio connected account error is preserved for active-upstream
// fallback instead of being mistaken for a deleted remote hook.
func (c *Client) DeleteGitHubRepoWebhook(ctx context.Context, connectedAccountID, owner, repo, remoteWebhookID string) error {
	owner = strings.TrimSpace(owner)
	repo = strings.TrimSpace(repo)
	remoteWebhookID = strings.TrimSpace(remoteWebhookID)
	if owner == "" || repo == "" || remoteWebhookID == "" {
		return nil
	}
	endpoint := "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/hooks/" + url.PathEscape(remoteWebhookID)
	var ignored json.RawMessage
	err := c.proxy(ctx, proxyRequest{
		ConnectedAccountID: connectedAccountID,
		Endpoint:           endpoint,
		Method:             http.MethodDelete,
	}, &ignored, "delete GitHub repository webhook")
	if IsProviderNotFoundError(err) {
		return nil
	}
	return err
}

// IsWebhookPermissionError reports whether an upstream OAuth error indicates
// missing webhook scopes or repository/team admin permissions. Errors from
// Composio's own API (such as a missing connected account) return false.
func IsWebhookPermissionError(err error) bool {
	if status, ok := ErrorStatus(err); ok {
		if src, hasSrc := ErrorSourceOf(err); hasSrc && src == ErrorSourceComposio {
			return false
		}
		return status == http.StatusUnauthorized || status == http.StatusForbidden || status == http.StatusNotFound || status == http.StatusUnprocessableEntity
	}
	return false
}
