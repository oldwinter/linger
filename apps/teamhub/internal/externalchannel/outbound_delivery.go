package externalchannel

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	defaultSlackAPIBaseURL  = "https://slack.com/api"
	defaultLinearGraphQLURL = "https://api.linear.app/graphql"
	maxOutboundBodyBytes    = 64 << 10
)

// OutboundMessageReceipt captures the upstream message/comment ID and bot
// identity returned by an external channel send so callers can persist
// anti-loop delivery receipts.
type OutboundMessageReceipt struct {
	ExternalMessageID string
	BotActorID        string
}

// OutboundDeliveryError carries a structured error code and HTTP status from
// direct bot-token outbound sends without exposing raw provider error prose.
type OutboundDeliveryError struct {
	Provider   string
	Code       string
	HTTPStatus int
	Permanent  bool
	RateLimit  bool
}

func (e *OutboundDeliveryError) Error() string {
	if e.Code != "" {
		return e.Provider + " outbound delivery failed (" + e.Code + ")"
	}
	if e.HTTPStatus > 0 {
		return fmt.Sprintf("%s outbound delivery returned HTTP %d", e.Provider, e.HTTPStatus)
	}
	return e.Provider + " outbound delivery failed"
}

// OutboundErrorMeta exposes structured classification metadata without raw prose.
func (e *OutboundDeliveryError) OutboundErrorMeta() (code string, httpStatus int, permanent bool, rateLimit bool) {
	if e == nil {
		return "", 0, false, false
	}
	return e.Code, e.HTTPStatus, e.Permanent, e.RateLimit
}

func sanitizeOutboundCode(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(min(len(trimmed), 64))
	for _, r := range trimmed {
		if isSafeOutboundCodeRune(r) {
			b.WriteRune(r)
			if b.Len() >= 64 {
				break
			}
		}
	}
	return b.String()
}

func isSafeOutboundCodeRune(r rune) bool {
	switch {
	case r >= 'a' && r <= 'z':
		return true
	case r >= 'A' && r <= 'Z':
		return true
	case r >= '0' && r <= '9':
		return true
	case r == '_' || r == '-':
		return true
	default:
		return false
	}
}

func (s *Service) outboundHTTPClient() *http.Client {
	return &http.Client{
		Timeout:   20 * time.Second,
		Transport: networkactivity.ServerTransport(http.DefaultTransport, networkactivity.SourceSync, "routine_external_delivery"),
		// Disable automatic HTTP redirects (especially 307/308 POST redirects)
		// so outbound writes never replay requests or forward bot Bearer tokens
		// without re-running per-request authorization checks.
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

// PostSlackBotChannelMessage sends text to channelID using the encrypted bot
// token stored on an enabled external_channel_bindings row.
func (s *Service) PostSlackBotChannelMessage(
	ctx context.Context,
	tenantID, bindingID, agentActorID, channelID, text string,
) (OutboundMessageReceipt, error) {
	return s.postSlackBotChannelMessageToURL(ctx, defaultSlackAPIBaseURL+"/chat.postMessage", tenantID, bindingID, agentActorID, channelID, text, "")
}

// PostSlackBotChannelMessageWithIdempotency sends text to channelID with an
// optional invisible Slack message metadata idempotency key.
func (s *Service) PostSlackBotChannelMessageWithIdempotency(
	ctx context.Context,
	tenantID, bindingID, agentActorID, channelID, text, idempotencyKey string,
) (OutboundMessageReceipt, error) {
	return s.postSlackBotChannelMessageToURL(ctx, defaultSlackAPIBaseURL+"/chat.postMessage", tenantID, bindingID, agentActorID, channelID, text, idempotencyKey)
}

func (s *Service) postSlackBotChannelMessageToURL(
	ctx context.Context,
	endpointURL, tenantID, bindingID, agentActorID, channelID, text, idempotencyKey string,
) (OutboundMessageReceipt, error) {
	if airgap.Enabled() {
		return OutboundMessageReceipt{}, airgap.ErrBlocked
	}
	if !s.hasDB() || s.box == nil {
		return OutboundMessageReceipt{}, errors.New("external channel storage is unavailable")
	}
	channelID = strings.TrimSpace(channelID)
	text = strings.TrimSpace(text)
	if channelID == "" || text == "" {
		return OutboundMessageReceipt{}, errors.New("Slack channel ID and text are required")
	}
	row, err := s.queries().GetExternalChannelBindingByID(ctx, store.GetExternalChannelBindingByIDParams{
		ID:           bindingID,
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if err != nil {
		return OutboundMessageReceipt{}, err
	}
	if !row.Enabled || !strings.EqualFold(row.Provider, "slack") {
		return OutboundMessageReceipt{}, errors.New("Slack channel binding is disabled or invalid")
	}
	creds, err := s.openCredentials(tenantID, bindingID, row.CredentialsCiphertext)
	if err != nil {
		return OutboundMessageReceipt{}, err
	}
	token := strings.TrimSpace(creds.BotToken)
	if token == "" {
		return OutboundMessageReceipt{}, errors.New("Slack channel binding has no bot token configured")
	}

	reqBody := map[string]any{
		"channel": channelID,
		"text":    text,
	}
	if key := strings.TrimSpace(idempotencyKey); key != "" {
		reqBody["metadata"] = map[string]any{
			"event_type": "linger_routine_delivery",
			"event_payload": map[string]any{
				"idempotency_key": key,
			},
		}
	}
	payload, err := json.Marshal(reqBody)
	if err != nil {
		return OutboundMessageReceipt{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewReader(payload))
	if err != nil {
		return OutboundMessageReceipt{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	if err := composio.CheckRequestAuthorization(ctx); err != nil {
		return OutboundMessageReceipt{}, err
	}

	resp, err := s.outboundHTTPClient().Do(req)
	if err != nil {
		return OutboundMessageReceipt{}, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxOutboundBodyBytes))
	if err != nil {
		return OutboundMessageReceipt{}, err
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		return OutboundMessageReceipt{}, &OutboundDeliveryError{Provider: "slack", Code: "ratelimited", HTTPStatus: resp.StatusCode, RateLimit: true}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return OutboundMessageReceipt{}, &OutboundDeliveryError{
			Provider:   "slack",
			Code:       fmt.Sprintf("http_%d", resp.StatusCode),
			HTTPStatus: resp.StatusCode,
			Permanent:  resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != http.StatusRequestTimeout,
		}
	}
	var wire struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		Ts    string `json:"ts"`
	}
	if err := json.Unmarshal(body, &wire); err != nil {
		return OutboundMessageReceipt{}, &OutboundDeliveryError{Provider: "slack", Code: "invalid_response"}
	}
	if !wire.OK {
		code := sanitizeOutboundCode(wire.Error)
		if code == "ratelimited" {
			return OutboundMessageReceipt{}, &OutboundDeliveryError{Provider: "slack", Code: code, RateLimit: true}
		}
		permanent := false
		switch code {
		case "channel_not_found", "not_in_channel", "is_archived", "missing_scope", "invalid_auth", "account_inactive", "token_revoked", "msg_too_long":
			permanent = true
		}
		return OutboundMessageReceipt{}, &OutboundDeliveryError{Provider: "slack", Code: code, Permanent: permanent}
	}
	return OutboundMessageReceipt{
		ExternalMessageID: strings.TrimSpace(wire.Ts),
		BotActorID:        strings.TrimSpace(row.ExternalBotID),
	}, nil
}

// PostLinearBotIssueComment posts body to issueIdentifier using the encrypted
// API/bot token stored on an enabled Linear external_channel_bindings row.
func (s *Service) PostLinearBotIssueComment(
	ctx context.Context,
	tenantID, bindingID, agentActorID, issueIdentifier, body string,
) (OutboundMessageReceipt, error) {
	return s.postLinearBotIssueCommentToURL(ctx, defaultLinearGraphQLURL, tenantID, bindingID, agentActorID, issueIdentifier, body)
}

func (s *Service) postLinearBotIssueCommentToURL(
	ctx context.Context,
	graphqlURL, tenantID, bindingID, agentActorID, issueIdentifier, text string,
) (OutboundMessageReceipt, error) {
	if airgap.Enabled() {
		return OutboundMessageReceipt{}, airgap.ErrBlocked
	}
	if !s.hasDB() || s.box == nil {
		return OutboundMessageReceipt{}, errors.New("external channel storage is unavailable")
	}
	issueIdentifier = strings.TrimSpace(issueIdentifier)
	text = strings.TrimSpace(text)
	if issueIdentifier == "" || text == "" {
		return OutboundMessageReceipt{}, errors.New("Linear issue identifier and comment body are required")
	}
	row, err := s.queries().GetExternalChannelBindingByID(ctx, store.GetExternalChannelBindingByIDParams{
		ID:           bindingID,
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	if err != nil {
		return OutboundMessageReceipt{}, err
	}
	if !row.Enabled || !strings.EqualFold(row.Provider, "linear") {
		return OutboundMessageReceipt{}, errors.New("Linear channel binding is disabled or invalid")
	}
	creds, err := s.openCredentials(tenantID, bindingID, row.CredentialsCiphertext)
	if err != nil {
		return OutboundMessageReceipt{}, err
	}
	token := strings.TrimSpace(creds.BotToken)
	if token == "" {
		return OutboundMessageReceipt{}, errors.New("Linear channel binding has no API token configured")
	}

	callGraphQL := func(query string, variables map[string]any, dest any) error {
		encoded, merr := json.Marshal(map[string]any{"query": query, "variables": variables})
		if merr != nil {
			return merr
		}
		req, rerr := http.NewRequestWithContext(ctx, http.MethodPost, graphqlURL, bytes.NewReader(encoded))
		if rerr != nil {
			return rerr
		}
		// Linear OAuth tokens use Bearer; personal API keys (lin_api_...) are passed directly.
		if strings.HasPrefix(token, "lin_api_") {
			req.Header.Set("Authorization", token)
		} else {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		req.Header.Set("Content-Type", "application/json")
		if err := composio.CheckRequestAuthorization(ctx); err != nil {
			return err
		}
		resp, derr := s.outboundHTTPClient().Do(req)
		if derr != nil {
			return derr
		}
		defer resp.Body.Close()
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxOutboundBodyBytes))
		if readErr != nil {
			return readErr
		}
		if resp.StatusCode == http.StatusTooManyRequests {
			return &OutboundDeliveryError{Provider: "linear", Code: "ratelimited", HTTPStatus: resp.StatusCode, RateLimit: true}
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return &OutboundDeliveryError{
				Provider:   "linear",
				Code:       fmt.Sprintf("http_%d", resp.StatusCode),
				HTTPStatus: resp.StatusCode,
				Permanent:  resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != http.StatusRequestTimeout,
			}
		}
		var env struct {
			Data   json.RawMessage `json:"data"`
			Errors []struct {
				Extensions map[string]any `json:"extensions"`
			} `json:"errors"`
		}
		if uerr := json.Unmarshal(raw, &env); uerr != nil {
			return &OutboundDeliveryError{Provider: "linear", Code: "invalid_response"}
		}
		if len(env.Errors) > 0 {
			var rawCode, rawType string
			if ext := env.Errors[0].Extensions; ext != nil {
				rawCode, _ = ext["code"].(string)
				rawType, _ = ext["type"].(string)
			}
			safeCode := composio.SafeLinearErrorCode(rawCode, rawType)
			if safeCode == "provider_rate_limited" {
				return &OutboundDeliveryError{Provider: "linear", Code: "ratelimited", RateLimit: true}
			}
			permanent := safeCode == "provider_permission_denied" || safeCode == "provider_target_not_found"
			return &OutboundDeliveryError{Provider: "linear", Code: safeCode, Permanent: permanent}
		}
		return json.Unmarshal(env.Data, dest)
	}

	var issueResp struct {
		Issue *struct {
			ID string `json:"id"`
		} `json:"issue"`
	}
	if err := callGraphQL(`query ResolveIssue($id: String!) { issue(id: $id) { id } }`, map[string]any{"id": issueIdentifier}, &issueResp); err != nil {
		return OutboundMessageReceipt{}, err
	}
	if issueResp.Issue == nil || strings.TrimSpace(issueResp.Issue.ID) == "" {
		return OutboundMessageReceipt{}, fmt.Errorf("Linear issue %q not found", issueIdentifier)
	}

	var cmtResp struct {
		CommentCreate struct {
			Success bool `json:"success"`
			Comment struct {
				ID string `json:"id"`
			} `json:"comment"`
		} `json:"commentCreate"`
	}
	if err := callGraphQL(
		`mutation CreateComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }`,
		map[string]any{"input": map[string]any{"issueId": strings.TrimSpace(issueResp.Issue.ID), "body": text}},
		&cmtResp,
	); err != nil {
		return OutboundMessageReceipt{}, err
	}
	if !cmtResp.CommentCreate.Success || strings.TrimSpace(cmtResp.CommentCreate.Comment.ID) == "" {
		return OutboundMessageReceipt{}, errors.New("Linear commentCreate did not return a comment ID")
	}
	return OutboundMessageReceipt{
		ExternalMessageID: strings.TrimSpace(cmtResp.CommentCreate.Comment.ID),
		BotActorID:        strings.TrimSpace(row.ExternalBotID),
	}, nil
}
