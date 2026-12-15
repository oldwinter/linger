package composio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// ErrWebhookListTruncated reports that remote webhook listing could not
// traverse all pages (page limit reached, missing cursor, invalid Link header,
// or pagination cycle) so reconciliation must fail closed instead of treating a
// partial list as complete.
var ErrWebhookListTruncated = errors.New("remote webhook list was truncated before pagination completed")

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

// ListGitHubRepoWebhooks lists all repository webhooks configured on owner/repo
// through the connected GitHub OAuth account via Composio's proxy. It traverses
// every page (honoring both Link rel="next" headers and full-page continuation)
// and returns ErrWebhookListTruncated instead of returning a partial list.
func (c *Client) ListGitHubRepoWebhooks(ctx context.Context, connectedAccountID, owner, repo string) ([]GitHubRepoWebhook, error) {
	return c.listGitHubRepoWebhooks(ctx, connectedAccountID, owner, repo, 100, 50)
}

func (c *Client) listGitHubRepoWebhooks(ctx context.Context, connectedAccountID, owner, repo string, perPage, maxPages int) ([]GitHubRepoWebhook, error) {
	owner = strings.TrimSpace(owner)
	repo = strings.TrimSpace(repo)
	if owner == "" || repo == "" {
		return nil, errors.New("invalid GitHub repository scope")
	}
	if perPage <= 0 {
		perPage = 100
	}
	if maxPages <= 0 {
		maxPages = 50
	}
	var out []GitHubRepoWebhook
	basePath := "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repo) + "/hooks"
	endpoint := basePath + "?per_page=" + strconv.Itoa(perPage) + "&page=1"
	seenEndpoints := make(map[string]struct{}, 4)
	seenHookIDs := make(map[string]struct{}, 16)

	for page := 1; page <= maxPages; page++ {
		if _, visited := seenEndpoints[endpoint]; visited {
			return nil, fmt.Errorf("%w: GitHub webhook pagination cycle", ErrWebhookListTruncated)
		}
		seenEndpoints[endpoint] = struct{}{}

		var wire []struct {
			ID     int64    `json:"id"`
			Active bool     `json:"active"`
			Events []string `json:"events"`
			Config struct {
				URL string `json:"url"`
			} `json:"config"`
		}
		headers, err := c.proxyWithHeaders(ctx, proxyRequest{
			ConnectedAccountID: connectedAccountID,
			Endpoint:           endpoint,
			Method:             http.MethodGet,
		}, &wire, "list GitHub repository webhooks")
		if err != nil {
			return nil, err
		}
		for _, item := range wire {
			if item.ID <= 0 {
				continue
			}
			idStr := strconv.FormatInt(item.ID, 10)
			if _, dup := seenHookIDs[idStr]; dup {
				continue
			}
			seenHookIDs[idStr] = struct{}{}
			out = append(out, GitHubRepoWebhook{
				ID:        idStr,
				Active:    item.Active,
				Events:    item.Events,
				ConfigURL: strings.TrimSpace(item.Config.URL),
			})
		}

		linkHeader := strings.TrimSpace(headerValue(headers, "link"))
		if linkHeader != "" {
			nextEndpoint, hasNext, valid, hasPaginationRel := parseGitHubWebhookLinkHeader(linkHeader, basePath)
			if hasNext {
				if !valid {
					return nil, fmt.Errorf("%w: invalid GitHub Link next header", ErrWebhookListTruncated)
				}
				if page == maxPages {
					return nil, fmt.Errorf("%w: GitHub webhook pagination exceeded %d pages", ErrWebhookListTruncated, maxPages)
				}
				endpoint = nextEndpoint
				continue
			}
			if len(wire) < perPage || hasPaginationRel {
				return out, nil
			}
		} else if len(wire) < perPage {
			return out, nil
		}

		if page == maxPages {
			return nil, fmt.Errorf("%w: GitHub webhook pagination exceeded %d pages", ErrWebhookListTruncated, maxPages)
		}
		endpoint = basePath + "?per_page=" + strconv.Itoa(perPage) + "&page=" + strconv.Itoa(page+1)
	}
	return nil, fmt.Errorf("%w: GitHub webhook pagination exceeded %d pages", ErrWebhookListTruncated, maxPages)
}

func parseGitHubWebhookLinkHeader(linkHeader, expectedPath string) (nextEndpoint string, hasNext bool, valid bool, hasPaginationRel bool) {
	rest := linkHeader
	for len(rest) > 0 {
		rest = strings.TrimLeft(rest, " \t,")
		if len(rest) == 0 {
			break
		}
		if rest[0] != '<' {
			if comma := strings.IndexByte(rest, ','); comma >= 0 {
				rest = rest[comma+1:]
				continue
			}
			break
		}
		closeIdx := strings.IndexByte(rest, '>')
		if closeIdx < 0 {
			break
		}
		rawTarget := strings.TrimSpace(rest[1:closeIdx])
		rest = rest[closeIdx+1:]

		paramPart := rest
		if comma := strings.IndexByte(rest, ','); comma >= 0 {
			paramPart = rest[:comma]
			rest = rest[comma+1:]
		} else {
			rest = ""
		}

		for _, param := range strings.Split(paramPart, ";") {
			k, v, ok := strings.Cut(strings.TrimSpace(param), "=")
			if !ok || !strings.EqualFold(strings.TrimSpace(k), "rel") {
				continue
			}
			relVal := strings.Trim(strings.TrimSpace(v), `"`)
			for _, token := range strings.Fields(relVal) {
				switch strings.ToLower(token) {
				case "prev", "first", "last":
					hasPaginationRel = true
				case "next":
					parsed, err := url.Parse(rawTarget)
					if err != nil || parsed.RawQuery == "" {
						return "", true, false, true
					}
					if parsed.EscapedPath() != expectedPath && parsed.Path != expectedPath {
						return "", true, false, true
					}
					return expectedPath + "?" + parsed.RawQuery, true, true, true
				}
			}
		}
	}
	return "", hasNext, false, hasPaginationRel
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
