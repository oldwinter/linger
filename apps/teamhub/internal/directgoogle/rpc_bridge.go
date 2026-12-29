package directgoogle

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	defaultRPCHTTPTimeout    = 35 * time.Second
	maxRPCResponseBytes      = 2 * 1024 * 1024
	maxRPCRetryAfterCooldown = 86400
)

// RPC bridge sentinel errors.
var (
	ErrNotConfigured      = errors.New("Direct Google OAuth is not configured for this account")
	ErrNotConnected       = errors.New("Direct Google OAuth is not connected on the Local Computer")
	ErrTokenRevoked       = errors.New("Google OAuth refresh token was revoked or expired")
	ErrHostOffline        = errors.New("no online Local Computer is available for Direct Google OAuth")
	ErrDaemonUnsupported  = errors.New("Local Computer must be updated to support Direct Google OAuth RPCs")
	ErrBridgeUnavailable  = errors.New("Direct Google OAuth RPC bridge is not configured")
	ErrUnsupportedAction  = errors.New("Google tool action is not supported by Direct Google OAuth RPC bridge")
	ErrRPCTimeout         = errors.New("Direct Google OAuth RPC timed out")
	ErrSecretLeakDetected = errors.New("Direct Google OAuth RPC response contained forbidden secret material")
)

// Canonical Local Computer Daemon actions for execute:google_direct.
const (
	ActionStatus                = "status"
	ActionGmailProfile          = "gmail_profile"
	ActionGmailList             = "gmail_list"
	ActionGmailGet              = "gmail_get"
	ActionGmailGetDraft         = "gmail_get_draft"
	ActionGmailCreateDraft      = "gmail_create_draft"
	ActionGmailUpdateDraft      = "gmail_update_draft"
	ActionGmailSendDraft        = "gmail_send_draft"
	ActionGmailSendEmail        = "gmail_send_email"
	ActionCalendarListCalendars = "calendar_list_calendars"
	ActionCalendarListEvents    = "calendar_list_events"
	ActionCalendarGetEvent      = "calendar_get_event"
	ActionCalendarCreateEvent   = "calendar_create_event"
	ActionCalendarUpdateEvent   = "calendar_update_event"
	ActionCalendarDeleteEvent   = "calendar_delete_event"
	ActionDriveListFiles        = "drive_list_files"
	ActionDriveGetFile          = "drive_get_file"
)

var toolSlugToDaemonAction = map[string]string{
	"GMAIL_GET_PROFILE":                 ActionGmailProfile,
	"GMAIL_FETCH_EMAILS":                ActionGmailList,
	"GMAIL_LIST_MESSAGES":               ActionGmailList,
	"GMAIL_SEARCH":                      ActionGmailList,
	"GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID": ActionGmailGet,
	"GMAIL_GET_MESSAGE":                 ActionGmailGet,
	"GMAIL_GET_DRAFT":                   ActionGmailGetDraft,
	"GMAIL_CREATE_EMAIL_DRAFT":          ActionGmailCreateDraft,
	"GMAIL_UPDATE_DRAFT":                ActionGmailUpdateDraft,
	"GMAIL_SEND_DRAFT":                  ActionGmailSendDraft,
	"GMAIL_SEND_EMAIL":                  ActionGmailSendEmail,
	"GMAIL_REPLY_TO_THREAD":             ActionGmailSendEmail,
	"GOOGLECALENDAR_LIST_CALENDARS":     ActionCalendarListCalendars,
	"GOOGLECALENDAR_EVENTS_LIST":        ActionCalendarListEvents,
	"GOOGLECALENDAR_LIST_EVENTS":        ActionCalendarListEvents,
	"GOOGLECALENDAR_EVENTS_GET":         ActionCalendarGetEvent,
	"GOOGLECALENDAR_GET_EVENT":          ActionCalendarGetEvent,
	"GOOGLECALENDAR_CREATE_EVENT":       ActionCalendarCreateEvent,
	"GOOGLECALENDAR_PATCH_EVENT":        ActionCalendarUpdateEvent,
	"GOOGLECALENDAR_UPDATE_EVENT":       ActionCalendarUpdateEvent,
	"GOOGLECALENDAR_DELETE_EVENT":       ActionCalendarDeleteEvent,
	"GOOGLEDRIVE_LIST_FILES":            ActionDriveListFiles,
	"GOOGLEDRIVE_FIND_FILE":             ActionDriveListFiles,
	"GOOGLEDRIVE_GET_FILE_METADATA":     ActionDriveGetFile,
	"GOOGLEDRIVE_GET_FILE":              ActionDriveGetFile,
}

// forbiddenSecretResponseKeys uses normalized alphanumeric-lowercase key names
// so snake_case, camelCase, and hyphenated secret fields are all rejected.
var forbiddenSecretResponseKeys = map[string]bool{
	"accesstoken":     true,
	"refreshtoken":    true,
	"clientsecret":    true,
	"idtoken":         true,
	"codeverifier":    true,
	"authorization":   true,
	"apikey":          true,
	"bearertoken":     true,
	"oauthtoken":      true,
	"clientassertion": true,
}

var errRPCRedirectsDisabled = errors.New("redirects are disabled for Direct Google OAuth RPC")

// MapToolToAction translates a canonical Google tool slug into the
// corresponding Local Computer Daemon execute:google_direct action.
func MapToolToAction(toolSlug string) (string, bool) {
	action, ok := toolSlugToDaemonAction[strings.ToUpper(strings.TrimSpace(toolSlug))]
	return action, ok
}

// ComputerTarget identifies the owner-scoped online Local Computer Daemon that
// holds the user's locally encrypted Direct Google OAuth credentials.
type ComputerTarget struct {
	TenantID     string
	OwnerActorID string
	ComputerID   string
}

// ComputerTargetResolver resolves an account's bound online Local Computer in
// a tenant. When computerID is non-empty, implementations MUST verify that the
// specified Computer belongs to (tenantID, accountID) and is online.
type ComputerTargetResolver interface {
	ResolveOnlineComputer(ctx context.Context, tenantID, accountID, computerID string) (ComputerTarget, error)
}

// RPCRequest carries one authorized Direct Google OAuth RPC forwarded from
// TeamHub to Node Services and onward to the bound Local Computer Daemon.
type RPCRequest struct {
	TenantID     string
	OwnerActorID string
	ComputerID   string
	Action       string
	Arguments    map[string]any
	ExpiresAt    *time.Time
}

// RPCResponse holds the secret-free response payload and observed token health
// telemetry returned by the Local Computer Daemon.
type RPCResponse struct {
	Action      string
	Result      map[string]any
	TokenHealth *TokenHealthSnapshot
}

// RPCTransport delivers one Direct Google OAuth RPC to a Local Computer Daemon
// via Node Services' internal bridge.
type RPCTransport interface {
	Execute(ctx context.Context, req RPCRequest) (RPCResponse, error)
}

// RPCError preserves structured error metadata and optional token health
// telemetry returned when a Direct Google OAuth RPC fails.
type RPCError struct {
	Code        string
	Message     string
	StatusCode  int
	RetryAfter  time.Duration
	RateLimited bool
	Retryable   bool
	Sentinel    error
	TokenHealth *TokenHealthSnapshot
}

// HTTPStatusCode returns the HTTP status code associated with the RPC failure.
func (e *RPCError) HTTPStatusCode() int {
	if e == nil {
		return 0
	}
	return e.StatusCode
}

// RetryAfterDuration returns any structured retry delay advertised by upstream.
func (e *RPCError) RetryAfterDuration() time.Duration {
	if e == nil {
		return 0
	}
	return e.RetryAfter
}

// IsRateLimited reports whether the RPC failure signals upstream rate limiting.
func (e *RPCError) IsRateLimited() bool {
	if e == nil {
		return false
	}
	return e.RateLimited || e.StatusCode == http.StatusTooManyRequests
}

// Error implements the error interface.
func (e *RPCError) Error() string {
	if e == nil {
		return ""
	}
	if e.Code != "" && e.Message != "" {
		return fmt.Sprintf("direct google RPC failed (%s): %s", e.Code, e.Message)
	}
	if e.Message != "" {
		return e.Message
	}
	if e.Sentinel != nil {
		return e.Sentinel.Error()
	}
	return "direct google RPC failed"
}

// Unwrap returns the underlying sentinel error for errors.Is matching.
func (e *RPCError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Sentinel
}

// ExecuteToolRequest describes one Direct Google OAuth tool invocation that
// must pass TeamHub's 4-tier write guardrails before any RPC is dispatched.
type ExecuteToolRequest struct {
	TenantID      string
	AccountID     string
	ConnectionID  string
	ComputerID    string
	ToolSlug      string
	WritePolicy   string
	Arguments     map[string]any
	DraftSnapshot *DraftSnapshot
}

// ExecuteConfirmedRequest describes a Sponsor-approved Direct Google OAuth
// mutation whose SHA-256 action digest and draft content digest must be
// re-verified immediately before RPC execution.
type ExecuteConfirmedRequest struct {
	TenantID     string
	AccountID    string
	ComputerID   string
	Confirmation PreparedConfirmation
	// CurrentDraft supplies the current draft content for draft-locked sends.
	// When nil for a draft-locked tool, RPCBridge fetches the live draft from
	// the Local Computer via read-only gmail_get_draft and verifies its SHA-256
	// digest before allowing the send.
	CurrentDraft *DraftSnapshot
}

// ExecuteToolResult captures the guardrail decision, optional confirmation
// payload when held, secret-free execution data, and synced token health.
type ExecuteToolResult struct {
	Executed     bool                  `json:"executed"`
	Held         bool                  `json:"held"`
	Decision     GuardrailDecision     `json:"decision"`
	Confirmation *PreparedConfirmation `json:"confirmation,omitempty"`
	Data         map[string]any        `json:"data,omitempty"`
	TokenHealth  *TokenHealthSnapshot  `json:"token_health,omitempty"`
}

// RPCBridge enforces Direct Google OAuth's 4-tier write guardrails and SHA-256
// draft locks before dispatching authorized tool calls to the user's running
// Local Computer Daemon and syncing observed token health back to TeamHub.
type RPCBridge struct {
	service   *Service
	resolver  ComputerTargetResolver
	transport RPCTransport
	logger    *slog.Logger
}

// NewRPCBridge constructs a live Direct Google OAuth RPC bridge.
func NewRPCBridge(service *Service, resolver ComputerTargetResolver, transport RPCTransport, logger *slog.Logger) *RPCBridge {
	if logger == nil {
		logger = slog.Default()
	}
	return &RPCBridge{
		service:   service,
		resolver:  resolver,
		transport: transport,
		logger:    logger,
	}
}

// ExecuteTool evaluates Direct Google OAuth's 4-tier guardrails FIRST, holding
// every TierConfirmStrict send/mutation with a SHA-256 confirmation payload
// without making any RPC call. Read-only and permitted preparatory writes are
// forwarded to the user's online Local Computer Daemon and their observed token
// health telemetry is automatically synced back into TeamHub.
func (b *RPCBridge) ExecuteTool(ctx context.Context, req ExecuteToolRequest) (ExecuteToolResult, error) {
	if b == nil || b.service == nil {
		return ExecuteToolResult{}, ErrBridgeUnavailable
	}
	cfg, err := b.service.GetConfig(ctx, req.TenantID, req.AccountID)
	if err != nil {
		return ExecuteToolResult{}, err
	}
	if !cfg.Configured {
		return ExecuteToolResult{}, ErrNotConfigured
	}

	// Enforce 4-tier write guardrails FIRST before resolving any host or touching RPC.
	decision := EvaluateGuardrail(req.ToolSlug, req.WritePolicy)
	if decision.Hold {
		connectionID := strings.TrimSpace(req.ConnectionID)
		if connectionID == "" {
			connectionID = "local_direct_google:" + strings.TrimSpace(req.TenantID) + ":" + strings.TrimSpace(req.AccountID)
		}
		prepared, _, prepErr := PrepareConfirmation(connectionID, decision.ToolSlug, req.WritePolicy, req.Arguments, req.DraftSnapshot)
		if prepErr != nil {
			return ExecuteToolResult{
				Executed: false,
				Held:     true,
				Decision: decision,
			}, prepErr
		}
		return ExecuteToolResult{
			Executed:     false,
			Held:         true,
			Decision:     decision,
			Confirmation: &prepared,
		}, nil
	}

	action, ok := MapToolToAction(decision.ToolSlug)
	if !ok {
		return ExecuteToolResult{Decision: decision}, fmt.Errorf("%w: %s", ErrUnsupportedAction, decision.ToolSlug)
	}

	resp, err := b.invokeAndSync(ctx, req.TenantID, req.AccountID, req.ComputerID, action, req.Arguments)
	if err != nil {
		return ExecuteToolResult{
			Executed:    false,
			Held:        false,
			Decision:    decision,
			TokenHealth: extractTokenHealth(err),
		}, err
	}
	return ExecuteToolResult{
		Executed:    true,
		Held:        false,
		Decision:    decision,
		Data:        resp.Result,
		TokenHealth: resp.TokenHealth,
	}, nil
}

// ExecuteConfirmedTool re-verifies the SHA-256 action digest and draft content
// lock for a Sponsor-approved Direct Google OAuth write BEFORE dispatching the
// confirmed mutation to the user's online Local Computer Daemon.
func (b *RPCBridge) ExecuteConfirmedTool(ctx context.Context, req ExecuteConfirmedRequest) (ExecuteToolResult, error) {
	if b == nil || b.service == nil {
		return ExecuteToolResult{}, ErrBridgeUnavailable
	}
	cfg, err := b.service.GetConfig(ctx, req.TenantID, req.AccountID)
	if err != nil {
		return ExecuteToolResult{}, err
	}
	if !cfg.Configured {
		return ExecuteToolResult{}, ErrNotConfigured
	}
	if req.Confirmation.AuthMode != AuthModeDirectOAuth {
		return ExecuteToolResult{}, fmt.Errorf("%w: confirmation auth_mode must be direct_oauth", ErrInvalid)
	}

	slug := strings.ToUpper(strings.TrimSpace(req.Confirmation.ToolSlug))
	decision := EvaluateGuardrail(slug, "")
	action, ok := MapToolToAction(slug)
	if !ok {
		return ExecuteToolResult{Decision: decision}, fmt.Errorf("%w: %s", ErrUnsupportedAction, slug)
	}

	// Verify the tamper-evident SHA-256 action digest BEFORE issuing any live
	// draft read RPC so tampered confirmation payloads never probe the host.
	if err := verifyActionDigest(req.Confirmation); err != nil {
		return ExecuteToolResult{Decision: decision}, err
	}

	currentDraft := req.CurrentDraft
	if currentDraft == nil && (req.Confirmation.DraftDigest != "" || decision.RequiresDraftLock) {
		draftID := extractStringArg(req.Confirmation.Arguments, "draft_id", "draftId", "id")
		if draftID != "" {
			fetched, fetchErr := b.fetchLiveDraftSnapshot(ctx, req.TenantID, req.AccountID, req.ComputerID, draftID)
			if fetchErr != nil {
				return ExecuteToolResult{
					Decision:    decision,
					TokenHealth: extractTokenHealth(fetchErr),
				}, fetchErr
			}
			currentDraft = &fetched
		}
	}

	// Re-verify tamper-evident SHA-256 action + draft digests BEFORE mutating RPC.
	if err := VerifyConfirmedExecution(req.Confirmation, currentDraft); err != nil {
		return ExecuteToolResult{Decision: decision}, err
	}

	resp, err := b.invokeAndSync(ctx, req.TenantID, req.AccountID, req.ComputerID, action, req.Confirmation.Arguments)
	if err != nil {
		return ExecuteToolResult{
			Executed:    false,
			Decision:    decision,
			TokenHealth: extractTokenHealth(err),
		}, err
	}
	return ExecuteToolResult{
		Executed:    true,
		Decision:    decision,
		Data:        resp.Result,
		TokenHealth: resp.TokenHealth,
	}, nil
}

// ProbeTokenHealth queries the user's online Local Computer Daemon for a fresh
// secret-free Direct Google OAuth token health snapshot and syncs it back into
// TeamHub without modifying user configuration.
func (b *RPCBridge) ProbeTokenHealth(ctx context.Context, tenantID, accountID, computerID string) (TokenHealthSnapshot, error) {
	if b == nil || b.service == nil {
		return TokenHealthSnapshot{}, ErrBridgeUnavailable
	}
	if err := b.service.authorize(ctx, tenantID, accountID); err != nil {
		return TokenHealthSnapshot{}, err
	}
	resp, err := b.invokeAndSync(ctx, tenantID, accountID, computerID, ActionStatus, nil)
	if err != nil {
		if health := extractTokenHealth(err); health != nil {
			return *health, err
		}
		return TokenHealthSnapshot{}, err
	}
	if resp.TokenHealth == nil {
		return TokenHealthSnapshot{}, nil
	}
	return *resp.TokenHealth, nil
}

func (b *RPCBridge) fetchLiveDraftSnapshot(ctx context.Context, tenantID, accountID, computerID, draftID string) (DraftSnapshot, error) {
	resp, err := b.invokeAndSync(ctx, tenantID, accountID, computerID, ActionGmailGetDraft, map[string]any{
		"draft_id": draftID,
	})
	if err != nil {
		return DraftSnapshot{}, err
	}
	return ExtractDraftSnapshotFromGmailDraft(draftID, resp.Result), nil
}

func (b *RPCBridge) invokeAndSync(
	ctx context.Context,
	tenantID, accountID, computerID, action string,
	arguments map[string]any,
) (RPCResponse, error) {
	if b.resolver == nil || b.transport == nil {
		return RPCResponse{}, ErrBridgeUnavailable
	}
	target, err := b.resolver.ResolveOnlineComputer(ctx, tenantID, accountID, computerID)
	if err != nil {
		return RPCResponse{}, err
	}
	if target.TenantID != tenantID || strings.TrimSpace(target.OwnerActorID) == "" || strings.TrimSpace(target.ComputerID) == "" {
		return RPCResponse{}, ErrForbidden
	}

	resp, rpcErr := b.transport.Execute(ctx, RPCRequest{
		TenantID:     target.TenantID,
		OwnerActorID: target.OwnerActorID,
		ComputerID:   target.ComputerID,
		Action:       action,
		Arguments:    normalizeArgumentsForDaemonAction(action, arguments),
	})

	health := resp.TokenHealth
	if health == nil {
		health = extractTokenHealth(rpcErr)
	}
	if health != nil {
		if _, syncErr := b.service.SyncTokenHealth(ctx, tenantID, accountID, *health); syncErr != nil {
			b.logger.WarnContext(ctx, "direct_google.sync_token_health_failed",
				"tenant_id", tenantID,
				"computer_id", target.ComputerID,
				"error", syncErr,
			)
		}
	}
	if rpcErr != nil {
		return RPCResponse{TokenHealth: health}, rpcErr
	}
	if err := assertSecretFreeMap(resp.Result); err != nil {
		return RPCResponse{}, err
	}
	return resp, nil
}

// ExtractDraftSnapshotFromGmailDraft extracts a canonical DraftSnapshot from a
// Gmail draft JSON object returned by the Local Computer Daemon so TeamHub can
// verify the SHA-256 draft content lock before sending.
func ExtractDraftSnapshotFromGmailDraft(draftID string, draftObj map[string]any) DraftSnapshot {
	snap := DraftSnapshot{
		DraftID: strings.TrimSpace(draftID),
	}
	if id, ok := draftObj["id"].(string); ok && strings.TrimSpace(id) != "" {
		snap.DraftID = strings.TrimSpace(id)
	}
	msg, _ := draftObj["message"].(map[string]any)
	payload, _ := msg["payload"].(map[string]any)
	headers, _ := payload["headers"].([]any)
	for _, rawHeader := range headers {
		h, _ := rawHeader.(map[string]any)
		name, _ := h["name"].(string)
		val, _ := h["value"].(string)
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "to":
			snap.To = append(snap.To, splitHeaderAddressList(val)...)
		case "cc":
			snap.Cc = append(snap.Cc, splitHeaderAddressList(val)...)
		case "bcc":
			snap.Bcc = append(snap.Bcc, splitHeaderAddressList(val)...)
		case "subject":
			snap.Subject = val
		}
	}
	extractGmailPayloadBodies(payload, &snap.BodyText, &snap.BodyHTML, &snap.AttachmentDigests)
	return snap
}

func extractGmailPayloadBodies(payload map[string]any, bodyText, bodyHTML *string, attachmentDigests *[]string) {
	if payload == nil {
		return
	}
	mimeType, _ := payload["mimeType"].(string)
	mimeType = strings.ToLower(strings.TrimSpace(mimeType))
	filename, _ := payload["filename"].(string)
	filename = strings.TrimSpace(filename)
	body, hasBody := payload["body"].(map[string]any)
	var attachmentID string
	var bodySize int64
	if hasBody {
		if id, ok := body["attachmentId"].(string); ok {
			attachmentID = strings.TrimSpace(id)
		}
		switch v := body["size"].(type) {
		case float64:
			bodySize = int64(v)
		case json.Number:
			if n, err := v.Int64(); err == nil {
				bodySize = n
			}
		case int:
			bodySize = int64(v)
		case int64:
			bodySize = v
		}
	}
	if filename != "" || attachmentID != "" {
		*attachmentDigests = append(*attachmentDigests, digestJSON(map[string]any{
			"filename":      filename,
			"mime_type":     mimeType,
			"attachment_id": attachmentID,
			"size":          bodySize,
		}))
	} else if hasBody {
		if encoded, ok := body["data"].(string); ok && encoded != "" {
			if decoded, err := decodeGmailBase64URL(encoded); err == nil {
				switch {
				case mimeType == "text/html":
					if *bodyHTML == "" {
						*bodyHTML = decoded
					} else {
						*bodyHTML += "\n" + decoded
					}
				case mimeType == "" || mimeType == "text/plain":
					if *bodyText == "" {
						*bodyText = decoded
					} else {
						*bodyText += "\n" + decoded
					}
				}
			}
		}
	}
	if parts, ok := payload["parts"].([]any); ok {
		for _, rawPart := range parts {
			if part, ok := rawPart.(map[string]any); ok {
				extractGmailPayloadBodies(part, bodyText, bodyHTML, attachmentDigests)
			}
		}
	}
}

func decodeGmailBase64URL(encoded string) (string, error) {
	if decoded, err := base64.RawURLEncoding.DecodeString(encoded); err == nil {
		return string(decoded), nil
	}
	decoded, err := base64.URLEncoding.DecodeString(encoded)
	if err != nil {
		return "", err
	}
	return string(decoded), nil
}

func splitHeaderAddressList(raw string) []string {
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return out
}

func extractStringArg(args map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := args[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// normalizeArgumentsForDaemonAction translates Composio/CLI camelCase and
// legacy alias field names into the canonical snake_case fields expected by the
// Local Computer Daemon without mutating the caller's argument map. It runs
// strictly after SHA-256 confirmation verification so action digests remain
// bound to the exact Sponsor-reviewed arguments.
func normalizeArgumentsForDaemonAction(action string, args map[string]any) map[string]any {
	if len(args) == 0 {
		return args
	}
	out := make(map[string]any, len(args)+4)
	for k, v := range args {
		out[k] = v
	}
	copyAlias := func(target string, aliases ...string) {
		if _, exists := out[target]; exists {
			return
		}
		for _, alias := range aliases {
			if val, ok := out[alias]; ok && val != nil {
				out[target] = val
				return
			}
		}
	}

	switch action {
	case ActionGmailList:
		copyAlias("label_ids", "labelIds")
		copyAlias("max_results", "maxResults")
		copyAlias("page_token", "pageToken")
	case ActionGmailGet:
		copyAlias("message_id", "messageId")
	case ActionGmailGetDraft, ActionGmailSendDraft:
		copyAlias("draft_id", "draftId")
	case ActionGmailCreateDraft, ActionGmailUpdateDraft, ActionGmailSendEmail:
		if action == ActionGmailUpdateDraft {
			copyAlias("draft_id", "draftId")
		}
		if _, hasTo := out["to"]; !hasTo {
			recipients := collectStringValues(out["recipient_email"], out["extra_recipients"])
			if len(recipients) > 0 {
				out["to"] = recipients
			}
		}
		if rawBodyText, ok := out["body_text"].(string); !ok || strings.TrimSpace(rawBodyText) == "" {
			if curBody, ok := out["body"].(string); !ok || strings.TrimSpace(curBody) == "" {
				for _, alias := range []string{"message_body", "html_body", "body_html", "content"} {
					if val, ok := out[alias].(string); ok && strings.TrimSpace(val) != "" {
						out["body"] = val
						break
					}
				}
			}
		}
		copyAlias("thread_id", "threadId")
	case ActionCalendarListCalendars:
		copyAlias("max_results", "maxResults")
		copyAlias("page_token", "pageToken")
	case ActionCalendarListEvents:
		copyAlias("calendar_id", "calendarId")
		copyAlias("time_min", "timeMin")
		copyAlias("time_max", "timeMax")
		copyAlias("single_events", "singleEvents")
		copyAlias("order_by", "orderBy")
		copyAlias("max_results", "maxResults")
		copyAlias("page_token", "pageToken")
	case ActionCalendarGetEvent, ActionCalendarDeleteEvent:
		copyAlias("calendar_id", "calendarId")
		copyAlias("event_id", "eventId")
		if action == ActionCalendarDeleteEvent {
			copyAlias("send_updates", "sendUpdates")
		}
	case ActionCalendarCreateEvent, ActionCalendarUpdateEvent:
		copyAlias("calendar_id", "calendarId")
		copyAlias("event_id", "eventId")
		copyAlias("send_updates", "sendUpdates")
		// A migrated connection can still have a Composio-shaped, approved
		// event. Translate only at this boundary and preserve native dates.
		for _, field := range []string{"start", "end"} {
			if _, exists := out[field]; !exists {
				if stamp := extractStringArg(out, field+"_datetime"); stamp != "" {
					out[field] = map[string]any{"dateTime": stamp}
				}
			}
		}
	case ActionDriveListFiles:
		copyAlias("page_size", "pageSize")
		copyAlias("page_token", "pageToken")
		copyAlias("order_by", "orderBy")
		copyAlias("include_items_from_all_drives", "includeItemsFromAllDrives")
	case ActionDriveGetFile:
		copyAlias("file_id", "fileId")
	}
	return out
}

func collectStringValues(values ...any) []string {
	var out []string
	for _, raw := range values {
		switch typed := raw.(type) {
		case string:
			if trimmed := strings.TrimSpace(typed); trimmed != "" {
				out = append(out, trimmed)
			}
		case []string:
			for _, item := range typed {
				if trimmed := strings.TrimSpace(item); trimmed != "" {
					out = append(out, trimmed)
				}
			}
		case []any:
			for _, item := range typed {
				if text, ok := item.(string); ok {
					if trimmed := strings.TrimSpace(text); trimmed != "" {
						out = append(out, trimmed)
					}
				}
			}
		}
	}
	return out
}

func extractTokenHealth(err error) *TokenHealthSnapshot {
	var rpcErr *RPCError
	if errors.As(err, &rpcErr) && rpcErr.TokenHealth != nil {
		return rpcErr.TokenHealth
	}
	return nil
}

func assertSecretFreeMap(value any) error {
	switch typed := value.(type) {
	case map[string]any:
		for k, v := range typed {
			if forbiddenSecretResponseKeys[normalizeSecretKeyName(k)] {
				return fmt.Errorf("%w: forbidden key %q", ErrSecretLeakDetected, k)
			}
			if err := assertSecretFreeMap(v); err != nil {
				return err
			}
		}
	case []any:
		for _, item := range typed {
			if err := assertSecretFreeMap(item); err != nil {
				return err
			}
		}
	case string:
		if googleSecretValuePattern.MatchString(typed) {
			return fmt.Errorf("%w: forbidden credential value detected in RPC payload", ErrSecretLeakDetected)
		}
	}
	return nil
}

func normalizeSecretKeyName(key string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			return r
		}
		return -1
	}, key)
}

// PGComputerResolver resolves online Local Computers from PostgreSQL using
// strict tenant and human-actor ownership matching.
type PGComputerResolver struct {
	pool *pgxpool.Pool
}

// NewPGComputerResolver builds a PostgreSQL-backed ComputerTargetResolver.
func NewPGComputerResolver(pool *pgxpool.Pool) *PGComputerResolver {
	return &PGComputerResolver{pool: pool}
}

// ResolveOnlineComputer finds the most recently seen online Local Computer
// owned by accountID in tenantID. When computerID is non-empty, only that
// specific Computer matches (and fails closed if offline or owned by another user).
func (r *PGComputerResolver) ResolveOnlineComputer(ctx context.Context, tenantID, accountID, computerID string) (ComputerTarget, error) {
	if r == nil || r.pool == nil {
		return ComputerTarget{}, ErrBridgeUnavailable
	}
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	computerID = strings.TrimSpace(computerID)
	if tenantID == "" || accountID == "" {
		return ComputerTarget{}, ErrInvalid
	}

	var target ComputerTarget
	var err error
	if computerID != "" {
		err = r.pool.QueryRow(ctx, `
			SELECT lc.owner_tenant_id::text, lc.owner_actor_id::text, lc.computer_id::text
			FROM public.actors a
			JOIN public.local_computers lc
			  ON lc.owner_tenant_id = a.tenant_id
			 AND lc.owner_actor_id = a.id
			 AND lc.computer_id = $3
			 AND lc.status = 'online'
			 AND lc.removed_at IS NULL
			WHERE a.tenant_id = $1 AND a.account_id = $2 AND a.kind = 'human'
			LIMIT 1
		`, tenantID, accountID, computerID).Scan(&target.TenantID, &target.OwnerActorID, &target.ComputerID)
	} else {
		err = r.pool.QueryRow(ctx, `
			SELECT lc.owner_tenant_id::text, lc.owner_actor_id::text, lc.computer_id::text
			FROM public.actors a
			JOIN public.local_computers lc
			  ON lc.owner_tenant_id = a.tenant_id
			 AND lc.owner_actor_id = a.id
			 AND lc.status = 'online'
			 AND lc.removed_at IS NULL
			WHERE a.tenant_id = $1 AND a.account_id = $2 AND a.kind = 'human'
			ORDER BY lc.last_seen_at DESC NULLS LAST, lc.computer_id
			LIMIT 1
		`, tenantID, accountID).Scan(&target.TenantID, &target.OwnerActorID, &target.ComputerID)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return ComputerTarget{}, ErrHostOffline
	}
	if err != nil {
		return ComputerTarget{}, err
	}
	return target, nil
}

// HTTPTransport forwards Direct Google OAuth RPC calls from TeamHub to Node
// Services' internal google-direct:execute bridge endpoint.
type HTTPTransport struct {
	baseURL       string
	internalToken string
	httpClient    *http.Client
	logger        *slog.Logger
}

// NewHTTPTransport builds an authenticated HTTPTransport targeting Node Services.
// Redirects are disabled so the internal bearer token is never forwarded.
func NewHTTPTransport(nodeServicesURL, internalToken string, httpClient *http.Client, logger *slog.Logger) *HTTPTransport {
	if logger == nil {
		logger = slog.Default()
	}
	return &HTTPTransport{
		baseURL:       strings.TrimRight(strings.TrimSpace(nodeServicesURL), "/"),
		internalToken: strings.TrimSpace(internalToken),
		httpClient:    hardenRPCHTTPClient(httpClient),
		logger:        logger,
	}
}

func hardenRPCHTTPClient(base *http.Client) *http.Client {
	var client http.Client
	if base != nil {
		client = *base
	}
	if client.Timeout <= 0 {
		client.Timeout = defaultRPCHTTPTimeout
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return errRPCRedirectsDisabled
	}
	return &client
}

type nodeServicesGoogleDirectRequest struct {
	Action    string         `json:"action"`
	Arguments map[string]any `json:"arguments,omitempty"`
	ExpiresAt string         `json:"expires_at,omitempty"`
}

type wireTokenHealth struct {
	Configured      bool     `json:"configured"`
	Connected       bool     `json:"connected"`
	TokenHealthy    bool     `json:"token_healthy"`
	NeedsReauth     bool     `json:"needs_reauth"`
	HasRefreshToken bool     `json:"has_refresh_token"`
	AccountEmail    string   `json:"account_email,omitempty"`
	Scopes          []string `json:"scopes,omitempty"`
	Services        []string `json:"services,omitempty"`
	TokenExpiresAt  string   `json:"token_expires_at,omitempty"`
	ObservedAt      string   `json:"observed_at"`
	LastError       string   `json:"last_error,omitempty"`
}

type nodeServicesGoogleDirectResponse struct {
	Action      string           `json:"action"`
	Result      map[string]any   `json:"result"`
	TokenHealth *wireTokenHealth `json:"token_health,omitempty"`
}

type nodeServicesGoogleDirectErrorResponse struct {
	Error struct {
		Code      string `json:"code"`
		Message   string `json:"message"`
		Retryable bool   `json:"retryable"`
	} `json:"error"`
	TokenHealth *wireTokenHealth `json:"token_health,omitempty"`
}

// Execute sends one Direct Google OAuth RPC request through Node Services and
// maps HTTP and Daemon error codes into typed sentinel errors while preserving
// any returned secret-free token health snapshot.
func (t *HTTPTransport) Execute(ctx context.Context, req RPCRequest) (RPCResponse, error) {
	if t == nil || t.baseURL == "" || t.internalToken == "" {
		return RPCResponse{}, ErrBridgeUnavailable
	}
	wireReq := nodeServicesGoogleDirectRequest{
		Action:    req.Action,
		Arguments: req.Arguments,
	}
	if req.ExpiresAt != nil && !req.ExpiresAt.IsZero() {
		wireReq.ExpiresAt = req.ExpiresAt.UTC().Format(time.RFC3339Nano)
	}
	payload, err := json.Marshal(wireReq)
	if err != nil {
		return RPCResponse{}, fmt.Errorf("encode Direct Google OAuth RPC request: %w", err)
	}

	tenantSeg, err := validateRPCPathSegment("tenant_id", req.TenantID)
	if err != nil {
		return RPCResponse{}, err
	}
	ownerSeg, err := validateRPCPathSegment("owner_actor_id", req.OwnerActorID)
	if err != nil {
		return RPCResponse{}, err
	}
	computerSeg, err := validateRPCPathSegment("computer_id", req.ComputerID)
	if err != nil {
		return RPCResponse{}, err
	}

	endpoint := fmt.Sprintf(
		"%s/v1/tenants/%s/owners/%s/local-computers/%s/google-direct:execute",
		t.baseURL,
		tenantSeg,
		ownerSeg,
		computerSeg,
	)
	callCtx, cancel := context.WithTimeout(ctx, defaultRPCHTTPTimeout)
	defer cancel()

	httpReq, err := http.NewRequestWithContext(callCtx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return RPCResponse{}, fmt.Errorf("build Direct Google OAuth RPC request: %w", unwrapURLError(err))
	}
	httpReq.Header.Set("Authorization", "Bearer "+t.internalToken)
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")

	resp, err := t.httpClient.Do(httpReq)
	if err != nil {
		unwrapped := unwrapURLError(err)
		if errors.Is(err, context.DeadlineExceeded) {
			return RPCResponse{}, &RPCError{Code: "GOOGLE_DIRECT_TIMEOUT", Message: unwrapped.Error(), Retryable: true, Sentinel: ErrRPCTimeout}
		}
		return RPCResponse{}, fmt.Errorf("call Node Services Direct Google OAuth bridge: %w", unwrapped)
	}
	defer func() { _ = resp.Body.Close() }()

	rawBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxRPCResponseBytes+1))
	if readErr != nil {
		return RPCResponse{}, fmt.Errorf("read Direct Google OAuth RPC response: %w", readErr)
	}
	if int64(len(rawBody)) > maxRPCResponseBytes {
		return RPCResponse{}, errors.New("Direct Google OAuth RPC response exceeded maximum size")
	}

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		var parsed nodeServicesGoogleDirectResponse
		if err := json.Unmarshal(rawBody, &parsed); err != nil {
			return RPCResponse{}, fmt.Errorf("decode Direct Google OAuth RPC response: %w", err)
		}
		return RPCResponse{
			Action:      parsed.Action,
			Result:      parsed.Result,
			TokenHealth: parsed.TokenHealth.toSnapshot(),
		}, nil
	}

	var errBody nodeServicesGoogleDirectErrorResponse
	_ = json.Unmarshal(rawBody, &errBody)
	code := strings.ToUpper(strings.TrimSpace(errBody.Error.Code))
	msg := RedactSensitiveText(strings.TrimSpace(errBody.Error.Message))
	if msg == "" {
		msg = http.StatusText(resp.StatusCode)
	}
	retryAfter, rateLimited := parseRPCRateLimitHeaders(time.Now(), resp.StatusCode, resp.Header, code)
	health := errBody.TokenHealth.toSnapshot()
	sentinel := mapRPCErrorSentinel(resp.StatusCode, code)
	return RPCResponse{TokenHealth: health}, &RPCError{
		Code:        code,
		Message:     msg,
		StatusCode:  resp.StatusCode,
		RetryAfter:  retryAfter,
		RateLimited: rateLimited,
		Retryable:   errBody.Error.Retryable || rateLimited || resp.StatusCode == http.StatusServiceUnavailable || resp.StatusCode == http.StatusGatewayTimeout,
		Sentinel:    sentinel,
		TokenHealth: health,
	}
}

func parseRPCRateLimitHeaders(now time.Time, statusCode int, headers http.Header, code string) (time.Duration, bool) {
	retryAfter, hasRetryAfter := parseRPCOptionalRetryAfter(now, headers.Get("Retry-After"))
	remainingZero := strings.TrimSpace(headers.Get("X-RateLimit-Remaining")) == "0"
	rateLimited := statusCode == http.StatusTooManyRequests ||
		code == "GOOGLE_DIRECT_RATE_LIMITED" ||
		(statusCode == http.StatusForbidden && (hasRetryAfter || remainingZero))
	if rateLimited && retryAfter == 0 {
		retryAfter = parseRPCRateLimitReset(now, headers.Get("X-RateLimit-Reset"))
	}
	return retryAfter, rateLimited
}

func parseRPCOptionalRetryAfter(now time.Time, value string) (time.Duration, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, false
	}
	maxDur := time.Duration(maxRPCRetryAfterCooldown) * time.Second
	if seconds, err := strconv.Atoi(value); err == nil {
		if seconds <= 0 {
			return 0, false
		}
		return time.Duration(min(seconds, maxRPCRetryAfterCooldown)) * time.Second, true
	}
	if retryAt, err := http.ParseTime(value); err == nil && retryAt.After(now) {
		return min(retryAt.Sub(now), maxDur), true
	}
	return 0, false
}

func parseRPCRateLimitReset(now time.Time, value string) time.Duration {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed <= 0 {
		return 0
	}
	maxDur := time.Duration(maxRPCRetryAfterCooldown) * time.Second
	if parsed > now.Unix() {
		delta := time.Unix(parsed, 0).Sub(now)
		return min(max(delta, time.Second), maxDur)
	}
	if parsed <= maxRPCRetryAfterCooldown {
		return time.Duration(parsed) * time.Second
	}
	return 0
}

func mapRPCErrorSentinel(statusCode int, code string) error {
	switch code {
	case "LOCAL_COMPUTER_OFFLINE", "LOCAL_COMPUTER_NOT_FOUND":
		return ErrHostOffline
	case "GOOGLE_DIRECT_UNSUPPORTED":
		return ErrDaemonUnsupported
	case "GOOGLE_DIRECT_FORBIDDEN":
		return ErrForbidden
	case "GOOGLE_DIRECT_NOT_CONFIGURED":
		return ErrNotConfigured
	case "GOOGLE_DIRECT_NOT_CONNECTED":
		return ErrNotConnected
	case "GOOGLE_DIRECT_TOKEN_REVOKED":
		return ErrTokenRevoked
	case "GOOGLE_DIRECT_INVALID":
		return ErrInvalid
	case "GOOGLE_DIRECT_TIMEOUT", "GOOGLE_DIRECT_EXPIRED":
		return ErrRPCTimeout
	case "GOOGLE_DIRECT_UNAVAILABLE":
		return ErrBridgeUnavailable
	}
	switch statusCode {
	case http.StatusServiceUnavailable, http.StatusNotFound:
		return ErrHostOffline
	case http.StatusForbidden:
		return ErrForbidden
	case http.StatusBadRequest:
		return ErrInvalid
	case http.StatusGatewayTimeout:
		return ErrRPCTimeout
	default:
		return nil
	}
}

func (w *wireTokenHealth) toSnapshot() *TokenHealthSnapshot {
	if w == nil {
		return nil
	}
	snap := &TokenHealthSnapshot{
		Configured:      w.Configured,
		Connected:       w.Connected,
		TokenHealthy:    w.TokenHealthy,
		NeedsReauth:     w.NeedsReauth,
		HasRefreshToken: w.HasRefreshToken,
		AccountEmail:    w.AccountEmail,
		Scopes:          append([]string(nil), w.Scopes...),
		Services:        append([]string(nil), w.Services...),
		LastError:       RedactSensitiveText(w.LastError),
	}
	if ts := parseWireTimestamp(w.TokenExpiresAt); ts != nil {
		snap.TokenExpiresAt = ts
	}
	if ts := parseWireTimestamp(w.ObservedAt); ts != nil {
		snap.ObservedAt = ts
	}
	return snap
}

func parseWireTimestamp(raw string) *time.Time {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	ts, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		return nil
	}
	utc := ts.UTC()
	return &utc
}

func validateRPCPathSegment(name, raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 256 || trimmed == "." || trimmed == ".." ||
		strings.ContainsAny(trimmed, "/\\?#%\r\n\x00") {
		return "", fmt.Errorf("%w: invalid %s", ErrInvalid, name)
	}
	return url.PathEscape(trimmed), nil
}

func unwrapURLError(err error) error {
	var urlErr *url.Error
	for errors.As(err, &urlErr) && urlErr.Err != nil {
		err = urlErr.Err
	}
	return err
}
