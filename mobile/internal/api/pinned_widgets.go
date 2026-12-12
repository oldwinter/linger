package api

import (
	"context"
	"errors"
	"fmt"
	"html"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// PinnedWidgetSizePreset controls companion card and Desktop floating window sizing.
type PinnedWidgetSizePreset string

const (
	PinnedWidgetSizeCompact PinnedWidgetSizePreset = "compact"
	PinnedWidgetSizeMedium  PinnedWidgetSizePreset = "medium"
	PinnedWidgetSizeWide    PinnedWidgetSizePreset = "wide"
)

// PinnedWidgetMetricTone provides a semantic color hint for a structured summary metric.
type PinnedWidgetMetricTone string

const (
	PinnedWidgetMetricNeutral  PinnedWidgetMetricTone = "neutral"
	PinnedWidgetMetricPositive PinnedWidgetMetricTone = "positive"
	PinnedWidgetMetricWarning  PinnedWidgetMetricTone = "warning"
	PinnedWidgetMetricDanger   PinnedWidgetMetricTone = "danger"
)

const (
	// MaxPinnedWidgetTitleRunes matches contracts/openapi/components/pinned-widgets.yaml.
	MaxPinnedWidgetTitleRunes = 120
	// MaxPinnedWidgetHTMLBytes caps html_fragment payloads at 128 KiB UTF-8 bytes.
	MaxPinnedWidgetHTMLBytes = 131072
	// MaxPinnedWidgetHeadlineRunes caps summary_json.headline.
	MaxPinnedWidgetHeadlineRunes = 160
	// MaxPinnedWidgetMetrics caps summary_json.metrics item count.
	MaxPinnedWidgetMetrics = 8
	// MaxPinnedWidgetMetricFieldRunes caps metric label and value rune length.
	MaxPinnedWidgetMetricFieldRunes = 64
	// MaxPinnedWidgetUpdatedLabelRunes caps summary_json.updated_label.
	MaxPinnedWidgetUpdatedLabelRunes = 64
	// DefaultMaxPinnedWidgets mirrors TeamHub's per-owner active card ceiling.
	DefaultMaxPinnedWidgets = 20
	// DefaultMaxDesktopPinnedWidgets mirrors TeamHub's floating Desktop window ceiling.
	DefaultMaxDesktopPinnedWidgets = 3
)

// ErrPinnedWidgetHTMLTooLarge indicates an html_fragment exceeding 128 KiB UTF-8 bytes.
var ErrPinnedWidgetHTMLTooLarge = errors.New("api: pinned widget html_fragment exceeds 128 KiB")

// PinnedWidgetSummaryMetric is one secret-free structured metric projected on a pinned live card.
type PinnedWidgetSummaryMetric struct {
	Label string                 `json:"label"`
	Value string                 `json:"value"`
	Tone  PinnedWidgetMetricTone `json:"tone,omitempty"`
}

// PinnedWidgetSummary is the structured, secret-free summary synced across Web, Desktop, and Mobile.
type PinnedWidgetSummary struct {
	Briefing     *CommuteBriefing            `json:"briefing,omitempty"`
	Headline     string                      `json:"headline,omitempty"`
	Metrics      []PinnedWidgetSummaryMetric `json:"metrics,omitempty"`
	UpdatedLabel string                      `json:"updated_label,omitempty"`
}

// PinnedWidget matches PinnedWidget in contracts/openapi/components/pinned-widgets.yaml.
type PinnedWidget struct {
	ID              string                 `json:"id"`
	TenantID        string                 `json:"tenant_id"`
	OwnerActorID    string                 `json:"owner_actor_id"`
	SourceRoomID    string                 `json:"source_room_id"`
	SourceMessageID string                 `json:"source_message_id"`
	Title           string                 `json:"title"`
	HTMLFragment    string                 `json:"html_fragment"`
	SummaryJSON     PinnedWidgetSummary    `json:"summary_json"`
	SizePreset      PinnedWidgetSizePreset `json:"size_preset"`
	DesktopPinned   bool                   `json:"desktop_pinned"`
	CreatedAt       time.Time              `json:"created_at"`
	UpdatedAt       time.Time              `json:"updated_at"`
}

// PinnedWidgetListResponse matches PinnedWidgetListResponse in OpenAPI.
type PinnedWidgetListResponse struct {
	Items              []PinnedWidget `json:"items"`
	MaxWidgets         int            `json:"max_widgets"`
	MaxDesktopPinned   int            `json:"max_desktop_pinned"`
	DesktopPinnedCount int            `json:"desktop_pinned_count"`
}

// CreatePinnedWidgetRequest matches CreatePinnedWidgetRequest in OpenAPI (strict JSON).
type CreatePinnedWidgetRequest struct {
	SourceRoomID    string                  `json:"source_room_id"`
	SourceMessageID string                  `json:"source_message_id"`
	Title           string                  `json:"title"`
	HTMLFragment    string                  `json:"html_fragment"`
	SummaryJSON     *PinnedWidgetSummary    `json:"summary_json,omitempty"`
	SizePreset      *PinnedWidgetSizePreset `json:"size_preset,omitempty"`
	DesktopPinned   *bool                   `json:"desktop_pinned,omitempty"`
}

// UpdatePinnedWidgetRequest matches UpdatePinnedWidgetRequest in OpenAPI (strict JSON).
type UpdatePinnedWidgetRequest struct {
	ExpectedUpdatedAt string                  `json:"expected_updated_at,omitempty"`
	Title             *string                 `json:"title,omitempty"`
	SizePreset        *PinnedWidgetSizePreset `json:"size_preset,omitempty"`
	DesktopPinned     *bool                   `json:"desktop_pinned,omitempty"`
	SummaryJSON       *PinnedWidgetSummary    `json:"summary_json,omitempty"`
}

// NormalizePinnedWidgetSizePreset clamps unknown presets to medium.
func NormalizePinnedWidgetSizePreset(p PinnedWidgetSizePreset) PinnedWidgetSizePreset {
	switch strings.ToLower(strings.TrimSpace(string(p))) {
	case string(PinnedWidgetSizeCompact):
		return PinnedWidgetSizeCompact
	case string(PinnedWidgetSizeWide):
		return PinnedWidgetSizeWide
	default:
		return PinnedWidgetSizeMedium
	}
}

// NormalizePinnedWidgetMetricTone clamps unknown tones to neutral.
func NormalizePinnedWidgetMetricTone(tone PinnedWidgetMetricTone) PinnedWidgetMetricTone {
	switch strings.ToLower(strings.TrimSpace(string(tone))) {
	case string(PinnedWidgetMetricPositive):
		return PinnedWidgetMetricPositive
	case string(PinnedWidgetMetricWarning):
		return PinnedWidgetMetricWarning
	case string(PinnedWidgetMetricDanger):
		return PinnedWidgetMetricDanger
	default:
		return PinnedWidgetMetricNeutral
	}
}

var (
	htmlHiddenBlockRe = regexp.MustCompile(`(?is)<(script|style|noscript|template|svg)[^>]*>.*?</(script|style|noscript|template|svg)>`)
	htmlCommentRe     = regexp.MustCompile(`(?s)<!--.*?-->`)
	htmlTagRe         = regexp.MustCompile(`(?s)<[^>]+>`)
	secretKeyPrefixRe = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,})\b`)
	secretPEMBlockRe  = regexp.MustCompile(`(?is)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	secretAssignRe    = regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|refresh[_-]?token|secret[_-]?key|password|passwd|private[_-]?key|client[_-]?secret)\s*[:=]\s*[^\s,;'"` + "`" + `]{4,}`)
	secretLocalPathRe = regexp.MustCompile(`(?:^|[\s(])(?:/Users/[^\s),;"']+|/home/[^\s),;"']+|[A-Za-z]:\\Users\\[^\s),;"']+)`)
)

// ScrubPinnedWidgetText strips control characters, common credential patterns,
// private key blocks, and personal home directory paths before surfacing text
// in card summaries or OS widget snapshots.
func ScrubPinnedWidgetText(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	s = secretPEMBlockRe.ReplaceAllString(s, "[REDACTED]")
	s = redactSensitiveErrorText(s)
	s = secretKeyPrefixRe.ReplaceAllString(s, "[REDACTED]")
	s = secretAssignRe.ReplaceAllString(s, "${1}=[REDACTED]")
	s = secretLocalPathRe.ReplaceAllString(s, " [REDACTED_PATH]")

	var b strings.Builder
	b.Grow(len(s))
	prevSpace := false
	for _, r := range s {
		if !utf8.ValidRune(r) || r == '\uFFFD' {
			continue
		}
		if unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t' {
			continue
		}
		if isBidiControlRune(r) {
			continue
		}
		if unicode.IsSpace(r) {
			if !prevSpace && b.Len() > 0 {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}
	return strings.TrimSpace(b.String())
}

func isBidiControlRune(r rune) bool {
	return (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) || r == 0x200E || r == 0x200F || r == 0x061C
}

// TruncateRunes trims s to at most maxRunes UTF-8 code points, appending an
// ellipsis when shortened.
func TruncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(strings.TrimSpace(s))
	if len(runes) <= maxRunes {
		return string(runes)
	}
	if maxRunes == 1 {
		return "\u2026"
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "\u2026"
}

// ExtractPlainTextFromHTMLFragment removes script/style/svg blocks and markup
// tags without executing any HTML/JS, returning scrubbed readable text.
func ExtractPlainTextFromHTMLFragment(fragment string, maxRunes int) string {
	if strings.TrimSpace(fragment) == "" {
		return ""
	}
	// Cap regex input defensively at 256 KiB even if caller passes an oversized string.
	if len(fragment) > MaxPinnedWidgetHTMLBytes*2 {
		fragment = fragment[:MaxPinnedWidgetHTMLBytes*2]
	}
	cleaned := htmlCommentRe.ReplaceAllString(fragment, " ")
	cleaned = htmlHiddenBlockRe.ReplaceAllString(cleaned, " ")
	cleaned = htmlTagRe.ReplaceAllString(cleaned, " ")
	cleaned = html.UnescapeString(cleaned)
	cleaned = ScrubPinnedWidgetText(cleaned)
	if maxRunes > 0 {
		cleaned = TruncateRunes(cleaned, maxRunes)
	}
	return cleaned
}

// BuildSafePinnedWidgetSummary derives a compact, secret-scrubbed summary_json
// suitable for initial 1-tap pinning from an inline chat html_fragment.
func BuildSafePinnedWidgetSummary(title, htmlFragment string) PinnedWidgetSummary {
	headline := ExtractPlainTextFromHTMLFragment(htmlFragment, MaxPinnedWidgetHeadlineRunes)
	cleanTitle := ScrubPinnedWidgetText(title)
	if headline != "" && cleanTitle != "" && strings.EqualFold(headline, cleanTitle) {
		headline = ""
	}
	return PinnedWidgetSummary{
		Headline: headline,
	}
}

// SanitizePinnedWidgetSummary clamps field lengths and scrubs every summary field.
func SanitizePinnedWidgetSummary(src PinnedWidgetSummary) PinnedWidgetSummary {
	out := PinnedWidgetSummary{
		Briefing:     src.Briefing,
		Headline:     TruncateRunes(ScrubPinnedWidgetText(src.Headline), MaxPinnedWidgetHeadlineRunes),
		UpdatedLabel: TruncateRunes(ScrubPinnedWidgetText(src.UpdatedLabel), MaxPinnedWidgetUpdatedLabelRunes),
	}
	if len(src.Metrics) > 0 {
		limit := len(src.Metrics)
		if limit > MaxPinnedWidgetMetrics {
			limit = MaxPinnedWidgetMetrics
		}
		metrics := make([]PinnedWidgetSummaryMetric, 0, limit)
		for _, m := range src.Metrics {
			if len(metrics) >= limit {
				break
			}
			lbl := TruncateRunes(ScrubPinnedWidgetText(m.Label), MaxPinnedWidgetMetricFieldRunes)
			val := TruncateRunes(ScrubPinnedWidgetText(m.Value), MaxPinnedWidgetMetricFieldRunes)
			if lbl == "" || val == "" {
				continue
			}
			metrics = append(metrics, PinnedWidgetSummaryMetric{
				Label: lbl,
				Value: val,
				Tone:  NormalizePinnedWidgetMetricTone(m.Tone),
			})
		}
		if len(metrics) > 0 {
			out.Metrics = metrics
		}
	}
	return out
}

// ListPinnedWidgets calls GET /v0/tenants/{tenantId}/pinned-widgets.
func (c *Client) ListPinnedWidgets(ctx context.Context, tenantID string) (PinnedWidgetListResponse, error) {
	tenantID = strings.TrimSpace(tenantID)
	if tenantID == "" {
		return PinnedWidgetListResponse{}, errors.New("api: tenant_id is required")
	}
	path := fmt.Sprintf("/v0/tenants/%s/pinned-widgets", url.PathEscape(tenantID))
	var out PinnedWidgetListResponse
	if err := c.DoJSON(ctx, http.MethodGet, path, nil, &out); err != nil {
		return PinnedWidgetListResponse{}, err
	}
	if out.Items == nil {
		out.Items = []PinnedWidget{}
	}
	if out.MaxWidgets <= 0 {
		out.MaxWidgets = DefaultMaxPinnedWidgets
	}
	if out.MaxDesktopPinned <= 0 {
		out.MaxDesktopPinned = DefaultMaxDesktopPinnedWidgets
	}
	return out, nil
}

// CreatePinnedWidget calls POST /v0/tenants/{tenantId}/pinned-widgets.
func (c *Client) CreatePinnedWidget(ctx context.Context, tenantID string, req CreatePinnedWidgetRequest) (PinnedWidget, error) {
	tenantID = strings.TrimSpace(tenantID)
	if tenantID == "" {
		return PinnedWidget{}, errors.New("api: tenant_id is required")
	}
	req.SourceRoomID = strings.TrimSpace(req.SourceRoomID)
	req.SourceMessageID = strings.TrimSpace(req.SourceMessageID)
	req.Title = TruncateRunes(ScrubPinnedWidgetText(req.Title), MaxPinnedWidgetTitleRunes)
	if req.SourceRoomID == "" || req.SourceMessageID == "" || req.Title == "" || strings.TrimSpace(req.HTMLFragment) == "" {
		return PinnedWidget{}, errors.New("api: source_room_id, source_message_id, title, and html_fragment are required")
	}
	if len(req.HTMLFragment) > MaxPinnedWidgetHTMLBytes {
		return PinnedWidget{}, ErrPinnedWidgetHTMLTooLarge
	}
	if req.SizePreset != nil {
		norm := NormalizePinnedWidgetSizePreset(*req.SizePreset)
		req.SizePreset = &norm
	}
	if req.SummaryJSON != nil {
		san := SanitizePinnedWidgetSummary(*req.SummaryJSON)
		req.SummaryJSON = &san
	}
	path := fmt.Sprintf("/v0/tenants/%s/pinned-widgets", url.PathEscape(tenantID))
	var out PinnedWidget
	if err := c.DoJSON(ctx, http.MethodPost, path, req, &out); err != nil {
		return PinnedWidget{}, err
	}
	return out, nil
}

// UpdatePinnedWidget calls PATCH /v0/tenants/{tenantId}/pinned-widgets/{widgetId}.
func (c *Client) UpdatePinnedWidget(ctx context.Context, tenantID, widgetID string, req UpdatePinnedWidgetRequest) (PinnedWidget, error) {
	tenantID = strings.TrimSpace(tenantID)
	widgetID = strings.TrimSpace(widgetID)
	if tenantID == "" || widgetID == "" {
		return PinnedWidget{}, errors.New("api: tenant_id and widget_id are required")
	}
	if req.Title != nil {
		clean := TruncateRunes(ScrubPinnedWidgetText(*req.Title), MaxPinnedWidgetTitleRunes)
		if clean == "" {
			return PinnedWidget{}, errors.New("api: title cannot be empty")
		}
		req.Title = &clean
	}
	if req.SizePreset != nil {
		norm := NormalizePinnedWidgetSizePreset(*req.SizePreset)
		req.SizePreset = &norm
	}
	if req.SummaryJSON != nil {
		san := SanitizePinnedWidgetSummary(*req.SummaryJSON)
		req.SummaryJSON = &san
	}
	path := fmt.Sprintf("/v0/tenants/%s/pinned-widgets/%s", url.PathEscape(tenantID), url.PathEscape(widgetID))
	var out PinnedWidget
	if err := c.DoJSON(ctx, http.MethodPatch, path, req, &out); err != nil {
		return PinnedWidget{}, err
	}
	return out, nil
}

// DeletePinnedWidget calls DELETE /v0/tenants/{tenantId}/pinned-widgets/{widgetId}.
func (c *Client) DeletePinnedWidget(ctx context.Context, tenantID, widgetID, expected string) error {
	tenantID = strings.TrimSpace(tenantID)
	widgetID = strings.TrimSpace(widgetID)
	if tenantID == "" || widgetID == "" {
		return errors.New("api: tenant_id and widget_id are required")
	}
	path := fmt.Sprintf("/v0/tenants/%s/pinned-widgets/%s", url.PathEscape(tenantID), url.PathEscape(widgetID))
	if expected != "" {
		path += "?expected_updated_at=" + url.QueryEscape(expected)
	}
	return c.DoJSON(ctx, http.MethodDelete, path, nil, nil)
}

type CommuteBriefing struct {
	Days    int      `json:"days"`
	Seconds int      `json:"seconds"`
	RoomIDs []string `json:"room_ids"`
}

type RenderBriefingRequest struct {
	ExpectedUpdatedAt string           `json:"expected_updated_at"`
	Preview           *CommuteBriefing `json:"preview,omitempty"`
	OutlineID         string           `json:"outline_id,omitempty"`
	AudioIndex        *int             `json:"audio_index,omitempty"`
}

type RenderBriefingResponse struct {
	Outline     []string `json:"outline"`
	OutlineID   string   `json:"outline_id"`
	AudioBase64 string   `json:"audio_base64,omitempty"`
}

func (c *Client) RenderPinnedBriefing(ctx context.Context, tenantID, widgetID string, req RenderBriefingRequest) (RenderBriefingResponse, error) {
	var out RenderBriefingResponse
	if tenantID == "" || widgetID == "" || req.ExpectedUpdatedAt == "" {
		return out, errors.New("api: missing briefing reference")
	}
	path := fmt.Sprintf("/v0/tenants/%s/pinned-widgets/%s/briefing", url.PathEscape(tenantID), url.PathEscape(widgetID))
	if req.AudioIndex != nil {
		// Use the same pinned transport, with the chapter deadline instead
		// of the ordinary 20s HTTP timeout. Previews retain the normal limit.
		ctx, cancel := context.WithTimeout(ctx, 35*time.Second)
		defer cancel()
		err := c.doJSON(ctx, c.sseHTTP, http.MethodPost, path, req, nil, &out)
		return out, err
	}
	err := c.DoJSON(ctx, http.MethodPost, path, req, &out)
	return out, err
}
