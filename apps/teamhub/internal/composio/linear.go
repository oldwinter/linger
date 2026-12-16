package composio

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
)

// RemoteWebhookDeleter lists and removes provider-hosted GitHub or Linear webhooks.
type RemoteWebhookDeleter interface {
	ListGitHubRepoWebhooks(ctx context.Context, connectedAccountID, owner, repo string) ([]GitHubRepoWebhook, error)
	DeleteGitHubRepoWebhook(ctx context.Context, connectedAccountID, owner, repo, remoteWebhookID string) error
	ListLinearWebhooks(ctx context.Context, connectedAccountID string) ([]LinearWebhook, error)
	DeleteLinearWebhook(ctx context.Context, connectedAccountID, remoteWebhookID string) error
}

// IsProviderNotFoundError reports whether an upstream provider behind
// Composio's proxy explicitly confirmed that a remote resource does not exist
// (provider HTTP 404/410 or structured Linear entity-not-found). Errors from
// Composio's own API (e.g. missing connected account) return false.
func IsProviderNotFoundError(err error) bool {
	if status, ok := ErrorStatus(err); ok && (status == http.StatusNotFound || status == http.StatusGone) {
		src, hasSrc := ErrorSourceOf(err)
		return hasSrc && src == ErrorSourceProvider
	}
	return isLinearGraphQLNotFoundError(err)
}

var jsonContentTypeHeaders = []proxyParameter{{Name: "Content-Type", Value: "application/json", Type: "header"}}

// IsRemoteWebhookPermissionError reports whether err is a structured GitHub or
// Linear webhook permission/authorization denial.
func IsRemoteWebhookPermissionError(err error) bool {
	return IsWebhookPermissionError(err) || IsLinearPermissionError(err)
}

// DefaultLinearManagedWebhookResources is the default Linear resource set
// subscribed when LingerX auto-provisions a managed Linear OAuth webhook.
var DefaultLinearManagedWebhookResources = []string{"Issue", "Comment", "IssueLabel"}

// LinearIdentity identifies the signed-in Linear OAuth viewer.
type LinearIdentity struct {
	UserID           string
	Name             string
	Email            string
	OrganizationID   string
	OrganizationName string
}

// LinearTeam is a minimal Linear team descriptor.
type LinearTeam struct {
	ID   string
	Key  string
	Name string
}

// LinearWebhook is a minimal Linear webhook descriptor.
type LinearWebhook struct {
	ID      string
	Label   string
	URL     string
	TeamID  string
	Enabled bool
}

// ErrLinearWebhookDeleteFailed reports that Linear webhookDelete returned
// success=false without a structured not-found error.
var ErrLinearWebhookDeleteFailed = errors.New("Linear webhookDelete did not succeed")

// LinearGraphQLError reports one or more structured GraphQL errors returned by
// Linear without exposing raw provider prose or arbitrary extension strings in
// error strings or logs.
type LinearGraphQLError struct {
	Code       string
	Type       string
	StatusCode int
}

func (e *LinearGraphQLError) Error() string {
	if code, ok := canonicalLinearErrorCode(e.Code); ok {
		return "Linear GraphQL error (" + code + ")"
	}
	if typ, ok := canonicalLinearErrorCode(e.Type); ok {
		return "Linear GraphQL error (" + typ + ")"
	}
	if e.StatusCode > 0 {
		return fmt.Sprintf("Linear GraphQL error (HTTP %d)", e.StatusCode)
	}
	return "Linear GraphQL error (linear_provider_error)"
}

func canonicalLinearErrorCode(raw string) (string, bool) {
	norm := strings.ToUpper(strings.TrimSpace(raw))
	norm = strings.ReplaceAll(norm, " ", "_")
	norm = strings.ReplaceAll(norm, "-", "_")
	switch norm {
	case "FORBIDDEN":
		return "FORBIDDEN", true
	case "UNAUTHORIZED":
		return "UNAUTHORIZED", true
	case "UNAUTHENTICATED":
		return "UNAUTHENTICATED", true
	case "AUTHENTICATION_ERROR":
		return "AUTHENTICATION_ERROR", true
	case "INSUFFICIENT_PERMISSIONS":
		return "INSUFFICIENT_PERMISSIONS", true
	case "PERMISSION_DENIED":
		return "PERMISSION_DENIED", true
	case "NOT_FOUND":
		return "NOT_FOUND", true
	case "ENTITY_NOT_FOUND":
		return "ENTITY_NOT_FOUND", true
	case "RATELIMITED", "RATE_LIMITED":
		return "RATELIMITED", true
	case "INVALID_INPUT", "BAD_USER_INPUT", "VALIDATION_ERROR", "GRAPHQL_VALIDATION_FAILED":
		return "INVALID_INPUT", true
	case "INTERNAL_SERVER_ERROR":
		return "INTERNAL_SERVER_ERROR", true
	case "SERVICE_UNAVAILABLE":
		return "SERVICE_UNAVAILABLE", true
	case "TIMEOUT", "LOCK_TIMEOUT":
		return "TIMEOUT", true
	case "CONFLICT":
		return "CONFLICT", true
	default:
		return "", false
	}
}

// SafeLinearErrorCode maps a Linear GraphQL extensions.code or extensions.type
// to a closed, fixed error code enum. Any unrecognized provider string maps to
// "linear_provider_error" so arbitrary external text never leaks to logs or jobs.
func SafeLinearErrorCode(code, typ string) string {
	canon, ok := canonicalLinearErrorCode(code)
	if !ok {
		canon, ok = canonicalLinearErrorCode(typ)
	}
	if !ok {
		return "linear_provider_error"
	}
	switch canon {
	case "FORBIDDEN", "UNAUTHORIZED", "UNAUTHENTICATED", "AUTHENTICATION_ERROR", "INSUFFICIENT_PERMISSIONS", "PERMISSION_DENIED":
		return "provider_permission_denied"
	case "NOT_FOUND", "ENTITY_NOT_FOUND":
		return "provider_target_not_found"
	case "RATELIMITED":
		return "provider_rate_limited"
	case "INVALID_INPUT":
		return "linear_invalid_input"
	case "INTERNAL_SERVER_ERROR":
		return "linear_internal_error"
	case "SERVICE_UNAVAILABLE":
		return "linear_service_unavailable"
	case "TIMEOUT":
		return "linear_timeout"
	case "CONFLICT":
		return "linear_conflict"
	default:
		return "linear_provider_error"
	}
}

// IsLinearPermissionError reports whether err is a structured Linear OAuth
// scope or admin permission denial (HTTP 401/403 or structured GraphQL
// extensions.code / extensions.type). Never inspects natural-language prose.
func IsLinearPermissionError(err error) bool {
	if IsWebhookPermissionError(err) {
		return true
	}
	var gqlErr *LinearGraphQLError
	if errors.As(err, &gqlErr) {
		if gqlErr.StatusCode == http.StatusUnauthorized || gqlErr.StatusCode == http.StatusForbidden {
			return true
		}
		switch strings.ToUpper(strings.TrimSpace(gqlErr.Code)) {
		case "FORBIDDEN", "UNAUTHORIZED", "UNAUTHENTICATED", "AUTHENTICATION_ERROR", "INSUFFICIENT_PERMISSIONS", "PERMISSION_DENIED":
			return true
		}
		switch strings.ToUpper(strings.TrimSpace(gqlErr.Type)) {
		case "FORBIDDEN", "UNAUTHORIZED", "UNAUTHENTICATED", "AUTHENTICATION_ERROR", "AUTHENTICATION ERROR", "INSUFFICIENT_PERMISSIONS", "PERMISSION_DENIED":
			return true
		}
	}
	return false
}

func isLinearGraphQLNotFoundError(err error) bool {
	var gqlErr *LinearGraphQLError
	if errors.As(err, &gqlErr) {
		if gqlErr.StatusCode == http.StatusNotFound || gqlErr.StatusCode == http.StatusGone {
			return true
		}
		switch strings.ToUpper(strings.TrimSpace(gqlErr.Code)) {
		case "NOT_FOUND", "ENTITY_NOT_FOUND":
			return true
		}
		switch strings.ToUpper(strings.TrimSpace(gqlErr.Type)) {
		case "ENTITY_NOT_FOUND", "NOT_FOUND", "ENTITY NOT FOUND":
			return true
		}
	}
	return false
}

// IsLinearNotFoundError reports whether err is a structured Linear
// entity-not-found error from the Linear provider itself (never a Composio
// API missing-connected-account 404/410).
func IsLinearNotFoundError(err error) bool {
	if status, ok := ErrorStatus(err); ok && (status == http.StatusNotFound || status == http.StatusGone) {
		src, hasSrc := ErrorSourceOf(err)
		return hasSrc && src == ErrorSourceProvider
	}
	return isLinearGraphQLNotFoundError(err)
}

func extractLinearGraphQLError(extensions map[string]any) *LinearGraphQLError {
	gqlErr := &LinearGraphQLError{}
	if extensions == nil {
		return gqlErr
	}
	if code, ok := extensions["code"].(string); ok {
		if canon, known := canonicalLinearErrorCode(code); known {
			gqlErr.Code = canon
		}
	}
	if typ, ok := extensions["type"].(string); ok {
		if canon, known := canonicalLinearErrorCode(typ); known {
			gqlErr.Type = canon
		}
	}
	for _, key := range []string{"statusCode", "status"} {
		if raw, ok := extensions[key]; ok {
			switch v := raw.(type) {
			case float64:
				gqlErr.StatusCode = int(v)
			case int:
				gqlErr.StatusCode = v
			}
		}
	}
	return gqlErr
}

func (c *Client) linearGraphQL(ctx context.Context, connectedAccountID, query string, variables map[string]any, target any, operation string) error {
	reqBody := map[string]any{
		"query": query,
	}
	if len(variables) > 0 {
		reqBody["variables"] = variables
	}
	encoded, err := json.Marshal(reqBody)
	if err != nil {
		return err
	}
	var envelope struct {
		Data   json.RawMessage `json:"data"`
		Errors []struct {
			Message    string         `json:"message"`
			Extensions map[string]any `json:"extensions"`
		} `json:"errors"`
	}
	if err := c.proxy(ctx, proxyRequest{
		ConnectedAccountID: connectedAccountID,
		Endpoint:           "/graphql",
		Method:             http.MethodPost,
		Parameters:         jsonContentTypeHeaders,
		Body:               encoded,
	}, &envelope, operation); err != nil {
		return err
	}
	if len(envelope.Errors) > 0 {
		return extractLinearGraphQLError(envelope.Errors[0].Extensions)
	}
	if target != nil && len(envelope.Data) > 0 {
		if err := json.Unmarshal(envelope.Data, target); err != nil {
			return fmt.Errorf("Linear %s returned an invalid response", operation)
		}
	}
	return nil
}

// IdentifyLinear queries the connected Linear viewer for verified owner
// identity (used for anti-self-triggering and connection reauthorization).
func (c *Client) IdentifyLinear(ctx context.Context, connectedAccountID string) (LinearIdentity, error) {
	const query = `query IdentifyViewer { viewer { id name email organization { id name } } }`
	var data struct {
		Viewer struct {
			ID           string `json:"id"`
			Name         string `json:"name"`
			Email        string `json:"email"`
			Organization struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			} `json:"organization"`
		} `json:"viewer"`
	}
	if err := c.linearGraphQL(ctx, connectedAccountID, query, nil, &data, "identify Linear viewer"); err != nil {
		return LinearIdentity{}, err
	}
	if strings.TrimSpace(data.Viewer.ID) == "" {
		return LinearIdentity{}, errors.New("Linear viewer response was incomplete")
	}
	return LinearIdentity{
		UserID:           strings.TrimSpace(data.Viewer.ID),
		Name:             strings.TrimSpace(data.Viewer.Name),
		Email:            strings.ToLower(strings.TrimSpace(data.Viewer.Email)),
		OrganizationID:   strings.TrimSpace(data.Viewer.Organization.ID),
		OrganizationName: strings.TrimSpace(data.Viewer.Organization.Name),
	}, nil
}

// ResolveLinearTeam resolves a Linear team reference (key, ID, or name) to its
// canonical team descriptor.
func (c *Client) ResolveLinearTeam(ctx context.Context, connectedAccountID, teamRef string) (LinearTeam, error) {
	want := strings.TrimSpace(teamRef)
	if want == "" || want == "*" {
		return LinearTeam{}, nil
	}
	const query = `query ListTeams { teams(first: 100) { nodes { id key name } } }`
	var data struct {
		Teams struct {
			Nodes []struct {
				ID   string `json:"id"`
				Key  string `json:"key"`
				Name string `json:"name"`
			} `json:"nodes"`
		} `json:"teams"`
	}
	if err := c.linearGraphQL(ctx, connectedAccountID, query, nil, &data, "list Linear teams"); err != nil {
		return LinearTeam{}, err
	}
	for _, node := range data.Teams.Nodes {
		if strings.EqualFold(want, strings.TrimSpace(node.Key)) ||
			strings.EqualFold(want, strings.TrimSpace(node.ID)) ||
			strings.EqualFold(want, strings.TrimSpace(node.Name)) {
			return LinearTeam{
				ID:   strings.TrimSpace(node.ID),
				Key:  strings.TrimSpace(node.Key),
				Name: strings.TrimSpace(node.Name),
			}, nil
		}
	}
	return LinearTeam{}, fmt.Errorf("Linear team %q not found", want)
}

// CreateLinearWebhook registers a managed Linear webhook via GraphQL
// webhookCreate. When teamID is empty, allPublicTeams is enabled.
func (c *Client) CreateLinearWebhook(
	ctx context.Context,
	connectedAccountID, callbackURL, secret, label, teamID string,
	resourceTypes []string,
) (LinearWebhook, error) {
	if strings.TrimSpace(callbackURL) == "" || strings.TrimSpace(secret) == "" {
		return LinearWebhook{}, errors.New("invalid Linear webhook provisioning request")
	}
	if len(resourceTypes) == 0 {
		resourceTypes = DefaultLinearManagedWebhookResources
	}
	input := map[string]any{
		"url":           callbackURL,
		"secret":        secret,
		"label":         strings.TrimSpace(label),
		"resourceTypes": resourceTypes,
		"enabled":       true,
	}
	if strings.TrimSpace(teamID) != "" {
		input["teamId"] = strings.TrimSpace(teamID)
	} else {
		input["allPublicTeams"] = true
	}
	const mutation = `mutation CreateWebhook($input: WebhookCreateInput!) {
  webhookCreate(input: $input) {
    success
    webhook { id label url enabled team { id } }
  }
}`
	var data struct {
		WebhookCreate struct {
			Success bool `json:"success"`
			Webhook struct {
				ID      string `json:"id"`
				Label   string `json:"label"`
				URL     string `json:"url"`
				Enabled bool   `json:"enabled"`
				Team    *struct {
					ID string `json:"id"`
				} `json:"team"`
			} `json:"webhook"`
		} `json:"webhookCreate"`
	}
	if err := c.linearGraphQL(ctx, connectedAccountID, mutation, map[string]any{"input": input}, &data, "create Linear webhook"); err != nil {
		return LinearWebhook{}, err
	}
	if !data.WebhookCreate.Success || strings.TrimSpace(data.WebhookCreate.Webhook.ID) == "" {
		return LinearWebhook{}, errors.New("Linear webhookCreate did not return a webhook ID")
	}
	out := LinearWebhook{
		ID:      strings.TrimSpace(data.WebhookCreate.Webhook.ID),
		Label:   strings.TrimSpace(data.WebhookCreate.Webhook.Label),
		URL:     strings.TrimSpace(data.WebhookCreate.Webhook.URL),
		Enabled: data.WebhookCreate.Webhook.Enabled,
	}
	if data.WebhookCreate.Webhook.Team != nil {
		out.TeamID = strings.TrimSpace(data.WebhookCreate.Webhook.Team.ID)
	}
	return out, nil
}

// ListLinearWebhooks lists all webhooks registered in the connected Linear
// workspace via GraphQL so uncertain creates can be reconciled by callback URL.
// It fails closed with ErrWebhookListTruncated whenever pagination cannot be
// traversed to completion (missing cursor, cursor cycle, or page cap reached).
func (c *Client) ListLinearWebhooks(ctx context.Context, connectedAccountID string) ([]LinearWebhook, error) {
	return c.listLinearWebhooks(ctx, connectedAccountID, 50)
}

func (c *Client) listLinearWebhooks(ctx context.Context, connectedAccountID string, maxPages int) ([]LinearWebhook, error) {
	const query = `query ListWebhooks($after: String) {
  webhooks(first: 100, after: $after) {
    nodes { id label url enabled team { id } }
    pageInfo { hasNextPage endCursor }
  }
}`
	if maxPages <= 0 {
		maxPages = 50
	}
	var out []LinearWebhook
	var afterCursor string
	seenCursors := make(map[string]struct{}, 4)
	seenHookIDs := make(map[string]struct{}, 16)
	for page := 0; page < maxPages; page++ {
		var vars map[string]any
		if afterCursor != "" {
			vars = map[string]any{"after": afterCursor}
		}
		var rawData json.RawMessage
		if err := c.linearGraphQL(ctx, connectedAccountID, query, vars, &rawData, "list Linear webhooks"); err != nil {
			return nil, err
		}
		trimmedData := bytes.TrimSpace(rawData)
		if len(trimmedData) == 0 || trimmedData[0] != '{' {
			return nil, fmt.Errorf("%w: Linear webhook list response missing data object", ErrWebhookListTruncated)
		}
		var data struct {
			Webhooks json.RawMessage `json:"webhooks"`
		}
		if err := json.Unmarshal(trimmedData, &data); err != nil {
			return nil, fmt.Errorf("%w: Linear webhook list response had malformed data", ErrWebhookListTruncated)
		}
		rawWebhooks := bytes.TrimSpace(data.Webhooks)
		if len(rawWebhooks) == 0 || rawWebhooks[0] != '{' {
			return nil, fmt.Errorf("%w: Linear webhook list response missing webhooks object", ErrWebhookListTruncated)
		}
		var webhooks struct {
			Nodes    json.RawMessage `json:"nodes"`
			PageInfo json.RawMessage `json:"pageInfo"`
		}
		if err := json.Unmarshal(rawWebhooks, &webhooks); err != nil {
			return nil, fmt.Errorf("%w: Linear webhook list response had malformed webhooks", ErrWebhookListTruncated)
		}
		rawNodes := bytes.TrimSpace(webhooks.Nodes)
		if len(rawNodes) == 0 || rawNodes[0] != '[' {
			return nil, fmt.Errorf("%w: Linear webhook list response missing or non-array nodes", ErrWebhookListTruncated)
		}
		var rawNodeItems []json.RawMessage
		if err := json.Unmarshal(rawNodes, &rawNodeItems); err != nil {
			return nil, fmt.Errorf("%w: Linear webhook list response had malformed nodes array", ErrWebhookListTruncated)
		}
		rawPageInfo := bytes.TrimSpace(webhooks.PageInfo)
		if len(rawPageInfo) == 0 || rawPageInfo[0] != '{' {
			return nil, fmt.Errorf("%w: Linear webhook list response missing pageInfo", ErrWebhookListTruncated)
		}
		var pageInfo struct {
			HasNextPage *bool   `json:"hasNextPage"`
			EndCursor   *string `json:"endCursor"`
		}
		if err := json.Unmarshal(rawPageInfo, &pageInfo); err != nil {
			return nil, fmt.Errorf("%w: Linear webhook list response had malformed pageInfo", ErrWebhookListTruncated)
		}
		if pageInfo.HasNextPage == nil {
			return nil, fmt.Errorf("%w: Linear webhook list response missing pageInfo.hasNextPage", ErrWebhookListTruncated)
		}
		for _, rawNode := range rawNodeItems {
			trimmedNode := bytes.TrimSpace(rawNode)
			if len(trimmedNode) == 0 || trimmedNode[0] != '{' {
				return nil, fmt.Errorf("%w: Linear webhook list entry was not a JSON object", ErrWebhookListTruncated)
			}
			var node struct {
				ID      *string `json:"id"`
				Label   string  `json:"label"`
				URL     string  `json:"url"`
				Enabled bool    `json:"enabled"`
				Team    *struct {
					ID string `json:"id"`
				} `json:"team"`
			}
			if err := json.Unmarshal(trimmedNode, &node); err != nil {
				return nil, fmt.Errorf("%w: Linear webhook list entry was malformed", ErrWebhookListTruncated)
			}
			if node.ID == nil {
				return nil, fmt.Errorf("%w: Linear webhook list entry missing id", ErrWebhookListTruncated)
			}
			id := strings.TrimSpace(*node.ID)
			if id == "" {
				return nil, fmt.Errorf("%w: Linear webhook list entry had blank id", ErrWebhookListTruncated)
			}
			if _, dup := seenHookIDs[id]; dup {
				continue
			}
			seenHookIDs[id] = struct{}{}
			item := LinearWebhook{
				ID:      id,
				Label:   strings.TrimSpace(node.Label),
				URL:     strings.TrimSpace(node.URL),
				Enabled: node.Enabled,
			}
			if node.Team != nil {
				item.TeamID = strings.TrimSpace(node.Team.ID)
			}
			out = append(out, item)
		}
		if !*pageInfo.HasNextPage {
			return out, nil
		}
		nextCursor := ""
		if pageInfo.EndCursor != nil {
			nextCursor = strings.TrimSpace(*pageInfo.EndCursor)
		}
		if nextCursor == "" {
			return nil, fmt.Errorf("%w: Linear webhook pagination reported hasNextPage without endCursor", ErrWebhookListTruncated)
		}
		if _, visited := seenCursors[nextCursor]; visited {
			return nil, fmt.Errorf("%w: Linear webhook pagination cursor cycle", ErrWebhookListTruncated)
		}
		seenCursors[nextCursor] = struct{}{}
		if page == maxPages-1 {
			return nil, fmt.Errorf("%w: Linear webhook pagination exceeded %d pages", ErrWebhookListTruncated, maxPages)
		}
		afterCursor = nextCursor
	}
	return nil, fmt.Errorf("%w: Linear webhook pagination exceeded %d pages", ErrWebhookListTruncated, maxPages)
}

// DeleteLinearWebhook removes a managed Linear webhook via GraphQL webhookDelete.
// Only provider-confirmed entity-not-found errors are treated as already removed.
func (c *Client) DeleteLinearWebhook(ctx context.Context, connectedAccountID, remoteWebhookID string) error {
	remoteWebhookID = strings.TrimSpace(remoteWebhookID)
	if remoteWebhookID == "" {
		return nil
	}
	const mutation = `mutation DeleteWebhook($id: String!) { webhookDelete(id: $id) { success } }`
	var data struct {
		WebhookDelete struct {
			Success bool `json:"success"`
		} `json:"webhookDelete"`
	}
	err := c.linearGraphQL(ctx, connectedAccountID, mutation, map[string]any{"id": remoteWebhookID}, &data, "delete Linear webhook")
	if IsProviderNotFoundError(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !data.WebhookDelete.Success {
		return ErrLinearWebhookDeleteFailed
	}
	return nil
}

// CreateLinearIssueComment resolves issueIdentifier (e.g. "ENG-123" or UUID)
// and posts body as a comment on that Linear issue, returning the created
// comment ID so LingerX can persist an anti-loop outbound receipt.
func (c *Client) CreateLinearIssueComment(ctx context.Context, connectedAccountID, issueIdentifier, body string) (string, error) {
	issueIdentifier = strings.TrimSpace(issueIdentifier)
	body = strings.TrimSpace(body)
	if issueIdentifier == "" || body == "" {
		return "", errors.New("Linear issue identifier and comment body are required")
	}
	const lookupQuery = `query ResolveIssue($id: String!) { issue(id: $id) { id identifier } }`
	var lookupData struct {
		Issue *struct {
			ID         string `json:"id"`
			Identifier string `json:"identifier"`
		} `json:"issue"`
	}
	if err := c.linearGraphQL(ctx, connectedAccountID, lookupQuery, map[string]any{"id": issueIdentifier}, &lookupData, "resolve Linear issue"); err != nil {
		return "", err
	}
	if lookupData.Issue == nil || strings.TrimSpace(lookupData.Issue.ID) == "" {
		return "", fmt.Errorf("Linear issue %q not found", issueIdentifier)
	}
	const commentMutation = `mutation CreateComment($input: CommentCreateInput!) {
  commentCreate(input: $input) {
    success
    comment { id }
  }
}`
	var commentData struct {
		CommentCreate struct {
			Success bool `json:"success"`
			Comment struct {
				ID string `json:"id"`
			} `json:"comment"`
		} `json:"commentCreate"`
	}
	if err := c.linearGraphQL(ctx, connectedAccountID, commentMutation, map[string]any{
		"input": map[string]any{
			"issueId": strings.TrimSpace(lookupData.Issue.ID),
			"body":    body,
		},
	}, &commentData, "create Linear issue comment"); err != nil {
		return "", err
	}
	if !commentData.CommentCreate.Success || strings.TrimSpace(commentData.CommentCreate.Comment.ID) == "" {
		return "", errors.New("Linear commentCreate did not return a comment ID")
	}
	return strings.TrimSpace(commentData.CommentCreate.Comment.ID), nil
}
