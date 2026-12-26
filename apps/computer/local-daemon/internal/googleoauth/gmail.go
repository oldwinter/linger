package googleoauth

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// GmailClient calls Google's official Gmail v1 REST API directly using OAuth
// tokens managed by Manager. Outbound message sending is intentionally excluded
// from automatic execution so writes always pass server-side confirmation.
type GmailClient struct {
	api apiClient
}

// NewGmailClient constructs a direct Gmail REST API adapter.
func NewGmailClient(manager *Manager) *GmailClient {
	base := DefaultGmailAPIBase
	if manager != nil {
		base = manager.endpoints.GmailBase
	}
	return &GmailClient{api: newAPIClient(manager, "gmail", base, defaultMaxJSONBytes)}
}

// GmailProfile is the authenticated mailbox profile metadata.
type GmailProfile struct {
	EmailAddress  string `json:"emailAddress"`
	MessagesTotal int64  `json:"messagesTotal"`
	ThreadsTotal  int64  `json:"threadsTotal"`
	HistoryID     string `json:"historyId"`
}

// ListMessagesOptions controls Gmail message listing and search queries.
type ListMessagesOptions struct {
	Query      string
	LabelIDs   []string
	MaxResults int
	PageToken  string
}

// GmailMessageRef is a compact reference returned by Gmail message list/search.
type GmailMessageRef struct {
	ID       string `json:"id"`
	ThreadID string `json:"threadId"`
}

// GmailMessageList is one page of Gmail message references.
type GmailMessageList struct {
	Messages           []GmailMessageRef `json:"messages"`
	NextPageToken      string            `json:"nextPageToken,omitempty"`
	ResultSizeEstimate int64             `json:"resultSizeEstimate"`
}

// GmailHeader is one RFC 2822 header on a Gmail message payload.
type GmailHeader struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// GmailPayload holds Gmail message headers, attachment metadata, and body parts.
type GmailPayload struct {
	MimeType string        `json:"mimeType,omitempty"`
	Filename string        `json:"filename,omitempty"`
	Headers  []GmailHeader `json:"headers,omitempty"`
	Body     struct {
		AttachmentID string `json:"attachmentId,omitempty"`
		Size         int    `json:"size,omitempty"`
		Data         string `json:"data,omitempty"`
	} `json:"body,omitempty"`
	Parts []GmailPayload `json:"parts,omitempty"`
}

// GmailMessage is a Gmail message resource.
type GmailMessage struct {
	ID           string       `json:"id"`
	ThreadID     string       `json:"threadId"`
	LabelIDs     []string     `json:"labelIds,omitempty"`
	Snippet      string       `json:"snippet,omitempty"`
	InternalDate string       `json:"internalDate,omitempty"`
	Payload      GmailPayload `json:"payload,omitempty"`
}

// GmailDraftInput specifies a new Gmail draft to create without sending.
type GmailDraftInput struct {
	To       []string
	Cc       []string
	Bcc      []string
	Subject  string
	BodyText string
	ThreadID string
}

// GmailDraft is a Gmail draft resource.
type GmailDraft struct {
	ID      string       `json:"id"`
	Message GmailMessage `json:"message"`
}

// GetProfile retrieves the connected Gmail user's profile.
func (c *GmailClient) GetProfile(ctx context.Context) (GmailProfile, error) {
	var out GmailProfile
	if err := c.api.doJSON(ctx, http.MethodGet, "/gmail/v1/users/me/profile", nil, nil, &out); err != nil {
		return GmailProfile{}, err
	}
	return out, nil
}

// ListMessages lists or searches Gmail messages matching opts.
func (c *GmailClient) ListMessages(ctx context.Context, opts ListMessagesOptions) (GmailMessageList, error) {
	q := url.Values{}
	if strings.TrimSpace(opts.Query) != "" {
		q.Set("q", strings.TrimSpace(opts.Query))
	}
	for _, label := range opts.LabelIDs {
		if trimmed := strings.TrimSpace(label); trimmed != "" {
			q.Add("labelIds", trimmed)
		}
	}
	if opts.MaxResults > 0 {
		limit := min(opts.MaxResults, 100)
		q.Set("maxResults", strconv.Itoa(limit))
	}
	if strings.TrimSpace(opts.PageToken) != "" {
		q.Set("pageToken", strings.TrimSpace(opts.PageToken))
	}
	var out GmailMessageList
	if err := c.api.doJSON(ctx, http.MethodGet, "/gmail/v1/users/me/messages", q, nil, &out); err != nil {
		return GmailMessageList{}, err
	}
	if out.Messages == nil {
		out.Messages = []GmailMessageRef{}
	}
	return out, nil
}

// GetMessage reads one Gmail message by ID. Supported formats are "full",
// "metadata", "minimal", and "raw" (default "full").
func (c *GmailClient) GetMessage(ctx context.Context, messageID, format string) (GmailMessage, error) {
	escapedID, err := validatePathSegment("message_id", messageID)
	if err != nil {
		return GmailMessage{}, err
	}
	q := url.Values{}
	format = strings.TrimSpace(format)
	if format == "" {
		format = "full"
	}
	switch format {
	case "full", "metadata", "minimal", "raw":
		q.Set("format", format)
	default:
		return GmailMessage{}, fmt.Errorf("%w: unsupported Gmail message format %q", ErrInvalidInput, format)
	}
	var out GmailMessage
	if err := c.api.doJSON(ctx, http.MethodGet, "/gmail/v1/users/me/messages/"+escapedID, q, nil, &out); err != nil {
		return GmailMessage{}, err
	}
	return out, nil
}

// CreateDraft saves a private Gmail draft without sending it. Header fields are
// strictly checked against CR/LF/NUL injection.
func (c *GmailClient) CreateDraft(ctx context.Context, input GmailDraftInput) (GmailDraft, error) {
	rawMessage, err := buildRFC2822Draft(input)
	if err != nil {
		return GmailDraft{}, err
	}
	msgPayload := map[string]any{
		"raw": base64.RawURLEncoding.EncodeToString([]byte(rawMessage)),
	}
	if tid := strings.TrimSpace(input.ThreadID); tid != "" {
		if _, err := validatePathSegment("thread_id", tid); err != nil {
			return GmailDraft{}, err
		}
		msgPayload["threadId"] = tid
	}
	body := map[string]any{"message": msgPayload}
	var out GmailDraft
	if err := c.api.doJSON(ctx, http.MethodPost, "/gmail/v1/users/me/drafts", nil, body, &out); err != nil {
		return GmailDraft{}, err
	}
	return out, nil
}

// GetDraft reads one Gmail draft by ID.
func (c *GmailClient) GetDraft(ctx context.Context, draftID string) (GmailDraft, error) {
	escapedID, err := validatePathSegment("draft_id", draftID)
	if err != nil {
		return GmailDraft{}, err
	}
	var out GmailDraft
	if err := c.api.doJSON(ctx, http.MethodGet, "/gmail/v1/users/me/drafts/"+escapedID, nil, nil, &out); err != nil {
		return GmailDraft{}, err
	}
	return out, nil
}

// UpdateDraft replaces the contents of an existing private Gmail draft without
// sending it. Header fields are strictly checked against CR/LF/NUL injection.
func (c *GmailClient) UpdateDraft(ctx context.Context, draftID string, input GmailDraftInput) (GmailDraft, error) {
	escapedID, err := validatePathSegment("draft_id", draftID)
	if err != nil {
		return GmailDraft{}, err
	}
	rawMessage, err := buildRFC2822Draft(input)
	if err != nil {
		return GmailDraft{}, err
	}
	msgPayload := map[string]any{
		"raw": base64.RawURLEncoding.EncodeToString([]byte(rawMessage)),
	}
	if tid := strings.TrimSpace(input.ThreadID); tid != "" {
		if _, err := validatePathSegment("thread_id", tid); err != nil {
			return GmailDraft{}, err
		}
		msgPayload["threadId"] = tid
	}
	body := map[string]any{
		"id":      strings.TrimSpace(draftID),
		"message": msgPayload,
	}
	var out GmailDraft
	if err := c.api.doJSON(ctx, http.MethodPut, "/gmail/v1/users/me/drafts/"+escapedID, nil, body, &out); err != nil {
		return GmailDraft{}, err
	}
	return out, nil
}

// SendDraft sends an existing Gmail draft. Callers MUST enforce server-side
// TierConfirmStrict Sponsor confirmation and SHA-256 draft digest verification
// immediately prior to invoking this method.
func (c *GmailClient) SendDraft(ctx context.Context, draftID string) (GmailMessage, error) {
	if _, err := validatePathSegment("draft_id", draftID); err != nil {
		return GmailMessage{}, err
	}
	body := map[string]any{"id": strings.TrimSpace(draftID)}
	var out GmailMessage
	if err := c.api.doJSON(ctx, http.MethodPost, "/gmail/v1/users/me/drafts/send", nil, body, &out); err != nil {
		return GmailMessage{}, err
	}
	return out, nil
}

// SendMessage sends an outbound Gmail message. Callers MUST enforce server-side
// TierConfirmStrict Sponsor confirmation prior to invoking this method.
func (c *GmailClient) SendMessage(ctx context.Context, input GmailDraftInput) (GmailMessage, error) {
	rawMessage, err := buildRFC2822Draft(input)
	if err != nil {
		return GmailMessage{}, err
	}
	body := map[string]any{
		"raw": base64.RawURLEncoding.EncodeToString([]byte(rawMessage)),
	}
	if tid := strings.TrimSpace(input.ThreadID); tid != "" {
		if _, err := validatePathSegment("thread_id", tid); err != nil {
			return GmailMessage{}, err
		}
		body["threadId"] = tid
	}
	var out GmailMessage
	if err := c.api.doJSON(ctx, http.MethodPost, "/gmail/v1/users/me/messages/send", nil, body, &out); err != nil {
		return GmailMessage{}, err
	}
	return out, nil
}

func buildRFC2822Draft(input GmailDraftInput) (string, error) {
	toList, err := sanitizeHeaderAddresses("to", input.To)
	if err != nil {
		return "", err
	}
	ccList, err := sanitizeHeaderAddresses("cc", input.Cc)
	if err != nil {
		return "", err
	}
	bccList, err := sanitizeHeaderAddresses("bcc", input.Bcc)
	if err != nil {
		return "", err
	}
	if len(toList)+len(ccList)+len(bccList) == 0 {
		return "", fmt.Errorf("%w: draft requires at least one recipient", ErrInvalidInput)
	}
	subject := strings.TrimSpace(input.Subject)
	if len(subject) > maxEmailSubjectBytes || hasASCIIControl(subject) {
		return "", fmt.Errorf("%w: draft subject must not contain control or newline characters", ErrInvalidInput)
	}
	var b strings.Builder
	if len(toList) > 0 {
		b.WriteString("To: " + strings.Join(toList, ", ") + "\r\n")
	}
	if len(ccList) > 0 {
		b.WriteString("Cc: " + strings.Join(ccList, ", ") + "\r\n")
	}
	if len(bccList) > 0 {
		b.WriteString("Bcc: " + strings.Join(bccList, ", ") + "\r\n")
	}
	if subject != "" {
		encodedSubject := encodeRFC2047Subject(subject)
		if err := validateSubjectHeaderLines(encodedSubject); err != nil {
			return "", err
		}
		b.WriteString("Subject: " + encodedSubject + "\r\n")
	}
	b.WriteString("MIME-Version: 1.0\r\n")
	b.WriteString("Content-Type: text/plain; charset=\"UTF-8\"\r\n")
	b.WriteString("\r\n")
	b.WriteString(input.BodyText)
	return b.String(), nil
}

func sanitizeHeaderAddresses(field string, values []string) ([]string, error) {
	out := make([]string, 0, len(values))
	for _, raw := range values {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if len(trimmed) > 320 || hasASCIIControl(trimmed) {
			return nil, fmt.Errorf("%w: invalid %s recipient header", ErrInvalidInput, field)
		}
		out = append(out, trimmed)
	}
	return out, nil
}
