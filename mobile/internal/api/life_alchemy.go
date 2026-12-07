package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// LifeTicketStampKind identifies a minimal woodcut postmark emblem embossed on a monthly ticket stub.
type LifeTicketStampKind string

const (
	LifeTicketStampPaper   LifeTicketStampKind = "paper"
	LifeTicketStampCompass LifeTicketStampKind = "compass"
	LifeTicketStampLantern LifeTicketStampKind = "lantern"
	LifeTicketStampSprout  LifeTicketStampKind = "sprout"
	LifeTicketStampArchive LifeTicketStampKind = "archive"
	LifeTicketStampSpark   LifeTicketStampKind = "spark"
)

// AllLifeTicketStampKinds enumerates the 6 valid woodcut stamp kinds in display order.
var AllLifeTicketStampKinds = []LifeTicketStampKind{
	LifeTicketStampPaper,
	LifeTicketStampCompass,
	LifeTicketStampLantern,
	LifeTicketStampSprout,
	LifeTicketStampArchive,
	LifeTicketStampSpark,
}

// LifeTicketSourceKind identifies a human personal record source backing a highlight or flashback.
type LifeTicketSourceKind string

const (
	LifeTicketSourceDailyReport  LifeTicketSourceKind = "daily_report"
	LifeTicketSourceWeeklyReport LifeTicketSourceKind = "weekly_report"
	LifeTicketSourcePocketNote   LifeTicketSourceKind = "pocket_note"
	LifeTicketSourceMeeting      LifeTicketSourceKind = "meeting"
	LifeTicketSourceWorkItem     LifeTicketSourceKind = "work_item"
	LifeTicketSourceTrackingItem LifeTicketSourceKind = "tracking_item"
)

// LifeFlashbackDistanceKind identifies the cross-time distance bucket of a slow flashback.
type LifeFlashbackDistanceKind string

const (
	LifeFlashbackDistanceOneYear     LifeFlashbackDistanceKind = "one_year"
	LifeFlashbackDistanceSixMonths   LifeFlashbackDistanceKind = "six_months"
	LifeFlashbackDistanceThreeMonths LifeFlashbackDistanceKind = "three_months"
	LifeFlashbackDistanceOneMonth    LifeFlashbackDistanceKind = "one_month"
	LifeFlashbackDistanceTwoWeeks    LifeFlashbackDistanceKind = "two_weeks"
	LifeFlashbackDistanceEarlier     LifeFlashbackDistanceKind = "earlier"
)

// LifeUndercurrentStatus represents the lifecycle state of a quiet 14-day undercurrent observation.
type LifeUndercurrentStatus string

const (
	LifeUndercurrentStatusCollecting LifeUndercurrentStatus = "collecting"
	LifeUndercurrentStatusSurfaced   LifeUndercurrentStatus = "surfaced"
	LifeUndercurrentStatusTrying     LifeUndercurrentStatus = "trying"
	LifeUndercurrentStatusDismissed  LifeUndercurrentStatus = "dismissed"
	LifeUndercurrentStatusMuted      LifeUndercurrentStatus = "muted"
)

// LifeFlashbackActionKind enumerates supported slow flashback actions.
type LifeFlashbackActionKind string

const (
	LifeFlashbackActionSkip     LifeFlashbackActionKind = "skip"
	LifeFlashbackActionSaveNote LifeFlashbackActionKind = "save_note"
)

// LifeUndercurrentActionKind enumerates supported zero-penalty undercurrent actions.
type LifeUndercurrentActionKind string

const (
	LifeUndercurrentActionTry     LifeUndercurrentActionKind = "try"
	LifeUndercurrentActionDismiss LifeUndercurrentActionKind = "dismiss"
	LifeUndercurrentActionMute    LifeUndercurrentActionKind = "mute"
)

const (
	// DefaultLifeAlchemyMonths matches contracts/openapi/paths/teamhub-public-life-alchemy.yaml.
	DefaultLifeAlchemyMonths = 6
	// MaxLifeAlchemyMonths caps the overview months query parameter.
	MaxLifeAlchemyMonths = 12
	// MaxLifeAlchemyNoteRunes caps ticket flipped_note, flashback note_excerpt, and feedback_note.
	MaxLifeAlchemyNoteRunes = 280
	// LifeUndercurrentRequiredDays is the minimum distinct active days before surfacing an observation.
	LifeUndercurrentRequiredDays = 14
)

var (
	lifeMonthKeyRe = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])$`)
	lifeDayKeyRe   = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)

	// ErrLifeAlchemyNoteTooLong indicates a reflection or feedback note exceeding 280 UTF-8 runes.
	ErrLifeAlchemyNoteTooLong = errors.New("api: life alchemy note exceeds 280 characters")
)

// LifeTicketSourceRef is an opaque provenance reference (never a local filesystem path).
type LifeTicketSourceRef struct {
	SourceKind LifeTicketSourceKind `json:"source_kind"`
	SourceDate string               `json:"source_date"`
	SourceRef  string               `json:"source_ref"`
}

// LifeTicketHighlight is one permanently secret- and path-scrubbed monthly highlight line.
type LifeTicketHighlight struct {
	ID         string               `json:"id"`
	Text       string               `json:"text"`
	SourceKind LifeTicketSourceKind `json:"source_kind"`
	SourceDate string               `json:"source_date"`
	SourceRef  string               `json:"source_ref,omitempty"`
}

// LifeTicketStats holds deterministic monthly record counts.
type LifeTicketStats struct {
	ActiveDays    int `json:"active_days"`
	DailyReports  int `json:"daily_reports"`
	WeeklyReports int `json:"weekly_reports"`
	PocketNotes   int `json:"pocket_notes"`
	Meetings      int `json:"meetings"`
	TasksResolved int `json:"tasks_resolved"`
	TrackingDone  int `json:"tracking_done"`
}

// LifeTicket matches LifeTicket in contracts/openapi/components/life-alchemy.yaml.
type LifeTicket struct {
	ID             string                `json:"id"`
	TenantID       string                `json:"tenant_id"`
	OwnerActorID   string                `json:"owner_actor_id"`
	MonthKey       string                `json:"month_key"`
	SerialNo       string                `json:"serial_no"`
	Title          string                `json:"title"`
	RedactedTitle  string                `json:"redacted_title"`
	Subtitle       string                `json:"subtitle"`
	StampKind      LifeTicketStampKind   `json:"stamp_kind"`
	StatsJSON      LifeTicketStats       `json:"stats_json"`
	Highlights     []LifeTicketHighlight `json:"highlights"`
	SourceRefs     []LifeTicketSourceRef `json:"source_refs"`
	RedactionCount int                   `json:"redaction_count"`
	FlippedNote    string                `json:"flipped_note"`
	IsSample       bool                  `json:"is_sample"`
	Redacted       bool                  `json:"redacted"`
	GeneratedAt    string                `json:"generated_at"`
	UpdatedAt      string                `json:"updated_at"`
}

// LifeSlowFlashback is today's single quiet cross-time echo card.
type LifeSlowFlashback struct {
	SourceRef      string                    `json:"source_ref"`
	SourceKind     LifeTicketSourceKind      `json:"source_kind"`
	SourceDate     string                    `json:"source_date"`
	DistanceKind   LifeFlashbackDistanceKind `json:"distance_kind"`
	DaysAgo        int                       `json:"days_ago"`
	Title          string                    `json:"title,omitempty"`
	Excerpt        string                    `json:"excerpt"`
	Redacted       bool                      `json:"redacted"`
	RedactionCount int                       `json:"redaction_count"`
}

// LifeUndercurrentSignal carries deterministic 14-day observation signal metadata.
type LifeUndercurrentSignal struct {
	Metric       string  `json:"metric"`
	RequiredDays int     `json:"required_days"`
	EvidenceDays int     `json:"evidence_days"`
	Ratio        float64 `json:"ratio,omitempty"`
	PeakLabel    string  `json:"peak_label,omitempty"`
}

// LifeUndercurrentExperiment represents one surfaced or active 14-day observation.
type LifeUndercurrentExperiment struct {
	ID              string                 `json:"id"`
	PatternKey      string                 `json:"pattern_key"`
	Title           string                 `json:"title"`
	Hypothesis      string                 `json:"hypothesis"`
	EvidenceSummary string                 `json:"evidence_summary"`
	EvidenceDays    int                    `json:"evidence_days"`
	RequiredDays    int                    `json:"required_days"`
	Status          LifeUndercurrentStatus `json:"status"`
	Signal          LifeUndercurrentSignal `json:"signal"`
	StartedAt       string                 `json:"started_at,omitempty"`
	EndsAt          string                 `json:"ends_at,omitempty"`
	FeedbackNote    string                 `json:"feedback_note"`
	UpdatedAt       string                 `json:"updated_at"`
}

// LifeUndercurrentSummary summarizes the single quiet undercurrent slot in the overview.
type LifeUndercurrentSummary struct {
	Status       LifeUndercurrentStatus      `json:"status"`
	EvidenceDays int                         `json:"evidence_days"`
	RequiredDays int                         `json:"required_days"`
	Experiment   *LifeUndercurrentExperiment `json:"experiment,omitempty"`
}

// LifeAlchemyOverviewResponse matches LifeAlchemyOverviewResponse in OpenAPI.
type LifeAlchemyOverviewResponse struct {
	ReferenceDay  string                  `json:"reference_day"`
	Redacted      bool                    `json:"redacted"`
	SamplePreview bool                    `json:"sample_preview"`
	MaxTickets    int                     `json:"max_tickets"`
	Tickets       []LifeTicket            `json:"tickets"`
	SlowFlashback *LifeSlowFlashback      `json:"slow_flashback,omitempty"`
	Undercurrent  LifeUndercurrentSummary `json:"undercurrent"`
}

// LifeAlchemyOverviewOptions configures GET /v0/tenants/{tenantId}/life-alchemy/overview.
// Redact defaults to true when nil so editorial masking is strictly on by default.
type LifeAlchemyOverviewOptions struct {
	Redact *bool
	Months int
	Day    string
}

// GenerateLifeTicketRequest matches GenerateLifeTicketRequest in OpenAPI (strict JSON).
type GenerateLifeTicketRequest struct {
	MonthKey *string `json:"month_key,omitempty"`
	Redact   *bool   `json:"redact,omitempty"`
}

// UpdateLifeTicketRequest matches UpdateLifeTicketRequest in OpenAPI (strict JSON).
type UpdateLifeTicketRequest struct {
	FlippedNote *string              `json:"flipped_note,omitempty"`
	StampKind   *LifeTicketStampKind `json:"stamp_kind,omitempty"`
	Redact      *bool                `json:"redact,omitempty"`
}

// LifeFlashbackActionRequest matches LifeFlashbackActionRequest in OpenAPI (strict JSON).
type LifeFlashbackActionRequest struct {
	SourceRef     string                  `json:"source_ref"`
	Action        LifeFlashbackActionKind `json:"action"`
	FlashbackDate *string                 `json:"flashback_date,omitempty"`
	NoteExcerpt   *string                 `json:"note_excerpt,omitempty"`
}

// LifeFlashbackActionResponse matches LifeFlashbackActionResponse in OpenAPI.
type LifeFlashbackActionResponse struct {
	SourceRef     string                  `json:"source_ref"`
	Action        LifeFlashbackActionKind `json:"action"`
	FlashbackDate string                  `json:"flashback_date"`
	SavedToPocket bool                    `json:"saved_to_pocket"`
}

// LifeUndercurrentActionRequest matches LifeUndercurrentActionRequest in OpenAPI (strict JSON).
type LifeUndercurrentActionRequest struct {
	Action       LifeUndercurrentActionKind `json:"action"`
	FeedbackNote *string                    `json:"feedback_note,omitempty"`
}

// NormalizeLifeTicketStampKind clamps unknown stamp names to "paper".
func NormalizeLifeTicketStampKind(k LifeTicketStampKind) LifeTicketStampKind {
	switch LifeTicketStampKind(strings.ToLower(strings.TrimSpace(string(k)))) {
	case LifeTicketStampCompass:
		return LifeTicketStampCompass
	case LifeTicketStampLantern:
		return LifeTicketStampLantern
	case LifeTicketStampSprout:
		return LifeTicketStampSprout
	case LifeTicketStampArchive:
		return LifeTicketStampArchive
	case LifeTicketStampSpark:
		return LifeTicketStampSpark
	default:
		return LifeTicketStampPaper
	}
}

// IsValidLifeMonthKey checks YYYY-MM format (01..12).
func IsValidLifeMonthKey(monthKey string) bool {
	return lifeMonthKeyRe.MatchString(strings.TrimSpace(monthKey))
}

// IsValidLifeDayKey checks YYYY-MM-DD format.
func IsValidLifeDayKey(day string) bool {
	return lifeDayKeyRe.MatchString(strings.TrimSpace(day))
}

// GetLifeAlchemyOverview calls GET /v0/tenants/{tenantId}/life-alchemy/overview.
func (c *Client) GetLifeAlchemyOverview(ctx context.Context, tenantID string, opts LifeAlchemyOverviewOptions) (LifeAlchemyOverviewResponse, error) {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		return LifeAlchemyOverviewResponse{}, errors.New("api: tenantID is required")
	}
	redact := true
	if opts.Redact != nil {
		redact = *opts.Redact
	}
	months := opts.Months
	if months <= 0 {
		months = DefaultLifeAlchemyMonths
	}
	if months > MaxLifeAlchemyMonths {
		months = MaxLifeAlchemyMonths
	}
	q := url.Values{}
	q.Set("redact", strconv.FormatBool(redact))
	q.Set("months", strconv.Itoa(months))
	if day := strings.TrimSpace(opts.Day); day != "" {
		if !IsValidLifeDayKey(day) {
			return LifeAlchemyOverviewResponse{}, fmt.Errorf("api: invalid life alchemy day %q", day)
		}
		q.Set("day", day)
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/life-alchemy/overview?%s", url.PathEscape(tid), q.Encode())
	var out LifeAlchemyOverviewResponse
	if err := c.DoJSON(ctx, http.MethodGet, endpoint, nil, &out); err != nil {
		return LifeAlchemyOverviewResponse{}, err
	}
	return out, nil
}

// GenerateLifeAlchemyTicket calls POST /v0/tenants/{tenantId}/life-alchemy/tickets/generate.
func (c *Client) GenerateLifeAlchemyTicket(ctx context.Context, tenantID string, req GenerateLifeTicketRequest) (LifeTicket, error) {
	tid := strings.TrimSpace(tenantID)
	if tid == "" {
		return LifeTicket{}, errors.New("api: tenantID is required")
	}
	payload := req
	if payload.MonthKey != nil {
		mk := strings.TrimSpace(*payload.MonthKey)
		if mk == "" {
			payload.MonthKey = nil
		} else if !IsValidLifeMonthKey(mk) {
			return LifeTicket{}, fmt.Errorf("api: invalid month_key %q", mk)
		} else {
			payload.MonthKey = &mk
		}
	}
	if payload.Redact == nil {
		defaultRedact := true
		payload.Redact = &defaultRedact
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/life-alchemy/tickets/generate", url.PathEscape(tid))
	var out LifeTicket
	if err := c.DoJSON(ctx, http.MethodPost, endpoint, payload, &out); err != nil {
		return LifeTicket{}, err
	}
	return out, nil
}

// UpdateLifeAlchemyTicket calls PATCH /v0/tenants/{tenantId}/life-alchemy/tickets/{ticketId}.
func (c *Client) UpdateLifeAlchemyTicket(ctx context.Context, tenantID, ticketID string, req UpdateLifeTicketRequest) (LifeTicket, error) {
	tid := strings.TrimSpace(tenantID)
	id := strings.TrimSpace(ticketID)
	if tid == "" || id == "" {
		return LifeTicket{}, errors.New("api: tenantID and ticketID are required")
	}
	payload := req
	if payload.FlippedNote != nil && utf8.RuneCountInString(*payload.FlippedNote) > MaxLifeAlchemyNoteRunes {
		return LifeTicket{}, ErrLifeAlchemyNoteTooLong
	}
	if payload.StampKind != nil {
		norm := NormalizeLifeTicketStampKind(*payload.StampKind)
		payload.StampKind = &norm
	}
	if payload.Redact == nil {
		defaultRedact := true
		payload.Redact = &defaultRedact
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/life-alchemy/tickets/%s", url.PathEscape(tid), url.PathEscape(id))
	var out LifeTicket
	if err := c.DoJSON(ctx, http.MethodPatch, endpoint, payload, &out); err != nil {
		return LifeTicket{}, err
	}
	return out, nil
}

// RecordLifeAlchemyFlashbackAction calls POST /v0/tenants/{tenantId}/life-alchemy/flashback/action.
func (c *Client) RecordLifeAlchemyFlashbackAction(ctx context.Context, tenantID string, req LifeFlashbackActionRequest) (LifeFlashbackActionResponse, error) {
	tid := strings.TrimSpace(tenantID)
	srcRef := strings.TrimSpace(req.SourceRef)
	if tid == "" || srcRef == "" {
		return LifeFlashbackActionResponse{}, errors.New("api: tenantID and source_ref are required")
	}
	if req.Action != LifeFlashbackActionSkip && req.Action != LifeFlashbackActionSaveNote {
		return LifeFlashbackActionResponse{}, fmt.Errorf("api: invalid flashback action %q", req.Action)
	}
	if req.NoteExcerpt != nil && utf8.RuneCountInString(*req.NoteExcerpt) > MaxLifeAlchemyNoteRunes {
		return LifeFlashbackActionResponse{}, ErrLifeAlchemyNoteTooLong
	}
	payload := req
	payload.SourceRef = srcRef
	if payload.FlashbackDate != nil {
		d := strings.TrimSpace(*payload.FlashbackDate)
		if d == "" {
			payload.FlashbackDate = nil
		} else if !IsValidLifeDayKey(d) {
			return LifeFlashbackActionResponse{}, fmt.Errorf("api: invalid flashback_date %q", d)
		} else {
			payload.FlashbackDate = &d
		}
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/life-alchemy/flashback/action", url.PathEscape(tid))
	var out LifeFlashbackActionResponse
	if err := c.DoJSON(ctx, http.MethodPost, endpoint, payload, &out); err != nil {
		return LifeFlashbackActionResponse{}, err
	}
	return out, nil
}

// ApplyLifeAlchemyUndercurrentAction calls POST /v0/tenants/{tenantId}/life-alchemy/undercurrents/{experimentId}/action.
func (c *Client) ApplyLifeAlchemyUndercurrentAction(ctx context.Context, tenantID, experimentID string, req LifeUndercurrentActionRequest) (LifeUndercurrentExperiment, error) {
	tid := strings.TrimSpace(tenantID)
	eid := strings.TrimSpace(experimentID)
	if tid == "" || eid == "" {
		return LifeUndercurrentExperiment{}, errors.New("api: tenantID and experimentID are required")
	}
	if req.Action != LifeUndercurrentActionTry && req.Action != LifeUndercurrentActionDismiss && req.Action != LifeUndercurrentActionMute {
		return LifeUndercurrentExperiment{}, fmt.Errorf("api: invalid undercurrent action %q", req.Action)
	}
	if req.FeedbackNote != nil && utf8.RuneCountInString(*req.FeedbackNote) > MaxLifeAlchemyNoteRunes {
		return LifeUndercurrentExperiment{}, ErrLifeAlchemyNoteTooLong
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/life-alchemy/undercurrents/%s/action", url.PathEscape(tid), url.PathEscape(eid))
	var out LifeUndercurrentExperiment
	if err := c.DoJSON(ctx, http.MethodPost, endpoint, req, &out); err != nil {
		return LifeUndercurrentExperiment{}, err
	}
	return out, nil
}
