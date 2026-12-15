// Package pinnedwidget owns personal Pinned Live Cards and persistent Live
// Panels synced across Web, Desktop floating windows, and Mobile companion
// widgets. Every mutation is strictly scoped to the authenticated Human Actor
// in one Tenant and validates source Room/Message or Routine access, capacity
// caps, HTML fragment size, declarative Live Panel bounds, and secret hygiene.
package pinnedwidget

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// MaxWidgetsPerOwner bounds how many active pinned live cards and Live Panels
	// one Human Actor may store in a Tenant.
	MaxWidgetsPerOwner = 20
	// MaxDesktopPinnedPerOwner bounds how many cards may be marked desktop_pinned
	// simultaneously, mirroring the Desktop 3-window ceiling.
	MaxDesktopPinnedPerOwner = 3
	// MaxTitleRunes bounds a pinned widget's display title.
	MaxTitleRunes = 120
	// MaxHTMLFragmentBytes bounds the raw UTF-8 byte length of html_fragment (128 KiB).
	MaxHTMLFragmentBytes = 128 * 1024
	// MaxSummaryJSONBytes bounds the serialized JSON size of summary_json (8 KiB).
	MaxSummaryJSONBytes = 8 * 1024
	// MaxSummaryMetrics bounds the number of metric tiles inside summary_json.
	MaxSummaryMetrics = 8
	// MaxSummaryHeadlineRunes bounds summary_json.headline length.
	MaxSummaryHeadlineRunes = 160
	// MaxSummaryLabelRunes bounds each metric label length.
	MaxSummaryLabelRunes = 64
	// MaxSummaryValueRunes bounds each metric value length.
	MaxSummaryValueRunes = 64
	// MaxSummaryUpdatedLabelRunes bounds summary_json.updated_label length.
	MaxSummaryUpdatedLabelRunes = 64

	// SizePresetCompact renders a compact floating card (320x240).
	SizePresetCompact = "compact"
	// SizePresetMedium renders a medium floating card (420x320).
	SizePresetMedium = "medium"
	// SizePresetWide renders a wide floating card (560x360).
	SizePresetWide = "wide"
)

var (
	// ErrInvalidInput reports malformed request fields outside allowed bounds.
	ErrInvalidInput = errors.New("invalid pinned widget input")
	// ErrPayloadTooLarge reports an html_fragment or panel_spec exceeding maximum size.
	ErrPayloadTooLarge = errors.New("pinned widget payload exceeds maximum size")
	// ErrSensitiveSummary reports potential credentials or secrets inside summary_json or panel_spec.
	ErrSensitiveSummary = errors.New("pinned widget content contains potential secrets")
	// ErrNotFound reports a missing widget or one owned by another Actor/Tenant.
	ErrNotFound = errors.New("pinned widget was not found")
	// ErrSourceNotFound reports a missing or unreadable source Room/Message.
	ErrSourceNotFound = errors.New("source room or message was not found")
	// ErrWidgetLimitReached reports that the owner already has MaxWidgetsPerOwner cards.
	ErrWidgetLimitReached = errors.New("maximum number of pinned live cards reached")
	// ErrDesktopPinLimitReached reports that the owner already has MaxDesktopPinnedPerOwner desktop-pinned cards.
	ErrDesktopPinLimitReached = errors.New("maximum number of desktop-pinned live cards reached")
)

// SummaryMetric represents one compact metric inside a widget's summary_json.
type SummaryMetric struct {
	Label string `json:"label"`
	Value string `json:"value"`
	Tone  string `json:"tone,omitempty"`
}

// Summary holds structured, secret-free card summary fields projected for
// mobile companion widgets and compact card lists.
type Summary struct {
	Briefing     *Briefing       `json:"briefing,omitempty"`
	Headline     string          `json:"headline,omitempty"`
	Metrics      []SummaryMetric `json:"metrics,omitempty"`
	UpdatedLabel string          `json:"updated_label,omitempty"`
}

// Widget represents a persisted personal Pinned Live Card or Live Panel.
type Widget struct {
	ID               string
	TenantID         string
	OwnerActorID     string
	SourceRoomID     string
	SourceMessageID  string
	Title            string
	HTMLFragment     string
	Summary          Summary
	SizePreset       string
	DesktopPinned    bool
	PanelKind        string
	TemplateKind     string
	DockHome         bool
	DockSidebar      bool
	PanelSpec        *LivePanelSpec
	BoundRoutineID   string
	LastRefreshedAt  *time.Time
	RefreshStatus    string
	RefreshErrorCode string
	CreatedAt        time.Time
	UpdatedAt        time.Time
}

// ListResult holds the owner's pinned widgets alongside capacity metadata.
type ListResult struct {
	Items              []Widget
	MaxWidgets         int
	MaxDesktopPinned   int
	DesktopPinnedCount int
}

// CreateInput contains validated parameters for pinning a new live card or Live Panel.
type CreateInput struct {
	SourceRoomID    string
	SourceMessageID string
	Title           string
	HTMLFragment    string
	Summary         *Summary
	SizePreset      *string
	DesktopPinned   *bool
	PanelKind       *string
	TemplateKind    *string
	DockHome        *bool
	DockSidebar     *bool
	PanelSpec       *LivePanelSpec
	BoundRoutineID  *string
}

// GenerateInput contains parameters for creating a Live Panel from a template or NL prompt.
type GenerateInput struct {
	TemplateKind    string
	Prompt          string
	Title           string
	SourceRoomID    string
	SourceMessageID string
	DockHome        bool
	DockSidebar     bool
	DesktopPinned   bool
	BoundRoutineID  string
	SizePreset      *string
}

// UpdateInput contains optional patch fields for an existing pinned live card or Live Panel.
type UpdateInput struct {
	ExpectedUpdatedAt *time.Time
	Title             *string
	SizePreset        *string
	DesktopPinned     *bool
	Summary           *Summary
	DockHome          *bool
	DockSidebar       *bool
	PanelSpec         *LivePanelSpec
	BoundRoutineID    *string
	ClearBoundRoutine bool
}

// CreateShareInput describes a new Public Garden share for a Live Panel.
type CreateShareInput struct {
	Title                string
	Description          string
	AllowTeamLiveRefresh bool
	CompanionSlug        string
	CompanionPublicURL   string
}

// Queries is the subset of sqlc store queries driven by Service.
type Queries interface {
	ListBriefingRooms(context.Context, store.ListBriefingRoomsParams) ([]string, error)
	ListBriefingExcerpts(context.Context, store.ListBriefingExcerptsParams) ([]store.ListBriefingExcerptsRow, error)
	LockPinnedWidgetsOwner(ctx context.Context, arg store.LockPinnedWidgetsOwnerParams) error
	HasPinnedWidgetSourceAccess(ctx context.Context, arg store.HasPinnedWidgetSourceAccessParams) (string, error)
	HasPinnedWidgetRoutineAccess(ctx context.Context, arg store.HasPinnedWidgetRoutineAccessParams) (store.HasPinnedWidgetRoutineAccessRow, error)
	ListPinnedWidgetsByOwner(ctx context.Context, arg store.ListPinnedWidgetsByOwnerParams) ([]store.PinnedWidget, error)
	GetPinnedWidgetByIDForOwner(ctx context.Context, arg store.GetPinnedWidgetByIDForOwnerParams) (store.PinnedWidget, error)
	CountPinnedWidgetsByOwner(ctx context.Context, arg store.CountPinnedWidgetsByOwnerParams) (int64, error)
	CountDesktopPinnedWidgetsByOwner(ctx context.Context, arg store.CountDesktopPinnedWidgetsByOwnerParams) (int64, error)
	InsertPinnedWidget(ctx context.Context, arg store.InsertPinnedWidgetParams) (store.PinnedWidget, error)
	UpdatePinnedWidget(ctx context.Context, arg store.UpdatePinnedWidgetParams) (store.PinnedWidget, error)
	DeletePinnedWidget(ctx context.Context, arg store.DeletePinnedWidgetParams) (int64, error)
	ListLatestRoutineRunsByRoutineIDs(ctx context.Context, arg store.ListLatestRoutineRunsByRoutineIDsParams) ([]store.ListLatestRoutineRunsByRoutineIDsRow, error)
	InsertLivePanelShare(ctx context.Context, arg store.InsertLivePanelShareParams) (store.LivePanelShare, error)
	ListLivePanelSharesByWidget(ctx context.Context, arg store.ListLivePanelSharesByWidgetParams) ([]store.LivePanelShare, error)
	RevokeLivePanelShare(ctx context.Context, arg store.RevokeLivePanelShareParams) (int64, error)
	GetActiveLivePanelShareByTokenHash(ctx context.Context, tokenHash []byte) (store.GetActiveLivePanelShareByTokenHashRow, error)
}

var _ Queries = (*store.Queries)(nil)

// TxRunner runs a unit of work inside a single PostgreSQL transaction.
type TxRunner func(ctx context.Context, fn func(q Queries) error) error

// Service manages personal Pinned Live Cards and persistent Live Panels with transactional cap checks.
type Service struct {
	queries Queries
	inTx    TxRunner
	newID   func() string
	now     func() time.Time
	logger  *slog.Logger
}

// NewService constructs a Service backed by a PostgreSQL connection pool.
func NewService(pool *pgxpool.Pool, logger *slog.Logger) *Service {
	var q Queries
	if pool != nil {
		q = store.New(pool)
	}
	return &Service{
		queries: q,
		inTx: func(ctx context.Context, fn func(q Queries) error) error {
			if pool == nil {
				return errors.New("pinned widget pool is not configured")
			}
			tx, err := pool.BeginTx(ctx, pgx.TxOptions{})
			if err != nil {
				return err
			}
			defer func() {
				_ = tx.Rollback(ctx)
			}()
			if err := fn(store.New(tx)); err != nil {
				return err
			}
			return tx.Commit(ctx)
		},
		newID:  func() string { return ids.New("pinned_widget") },
		now:    func() time.Time { return time.Now().UTC() },
		logger: logger,
	}
}

// NewServiceWithRunner constructs a Service with custom Queries and TxRunner,
// primarily for deterministic unit tests.
func NewServiceWithRunner(queries Queries, inTx TxRunner, newID func() string, logger *slog.Logger) *Service {
	if newID == nil {
		newID = func() string { return ids.New("pinned_widget") }
	}
	return &Service{
		queries: queries,
		inTx:    inTx,
		newID:   newID,
		now:     func() time.Time { return time.Now().UTC() },
		logger:  logger,
	}
}

// List returns the signed-in owner's pinned widgets and Live Panels ordered newest first.
func (s *Service) List(ctx context.Context, tenantID, ownerActorID string) (ListResult, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" ||
		!utf8.ValidString(tenantID) || !utf8.ValidString(ownerActorID) ||
		hasControlRune(tenantID) || hasControlRune(ownerActorID) {
		return ListResult{}, fmt.Errorf("%w: tenant_id and owner_actor_id are required", ErrInvalidInput)
	}
	rows, err := s.queries.ListPinnedWidgetsByOwner(ctx, store.ListPinnedWidgetsByOwnerParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		LimitRows:    MaxWidgetsPerOwner,
	})
	if err != nil {
		return ListResult{}, err
	}
	items := make([]Widget, 0, len(rows))
	var briefingRoomIDs []string
	var boundRoutineIDs []string
	for _, row := range rows {
		w := widgetFromRow(row)
		if b := w.Summary.Briefing; b != nil {
			briefingRoomIDs = append(briefingRoomIDs, w.SourceRoomID)
			briefingRoomIDs = append(briefingRoomIDs, b.RoomIDs...)
		}
		if w.BoundRoutineID != "" && !slices.Contains(boundRoutineIDs, w.BoundRoutineID) {
			boundRoutineIDs = append(boundRoutineIDs, w.BoundRoutineID)
		}
		items = append(items, w)
	}
	// Polling a wall costs at most one additional access query across all cards.
	if len(briefingRoomIDs) > 0 {
		allowed, err := s.queries.ListBriefingRooms(ctx, store.ListBriefingRoomsParams{TenantID: tenantID, OwnerActorID: ownerActorID, RoomIds: briefingRoomIDs})
		if err != nil {
			return ListResult{}, err
		}
		items = slices.DeleteFunc(items, func(w Widget) bool { return !w.canReadBriefing(allowed) })
	}
	// Hydrate latest freshness timestamp from background Automation runs in one batch query.
	if len(boundRoutineIDs) > 0 {
		if runs, runErr := s.queries.ListLatestRoutineRunsByRoutineIDs(ctx, store.ListLatestRoutineRunsByRoutineIDsParams{
			TenantID:   tenantID,
			RoutineIds: boundRoutineIDs,
		}); runErr == nil && len(runs) > 0 {
			byRoutine := make(map[string]store.ListLatestRoutineRunsByRoutineIDsRow, len(runs))
			for _, r := range runs {
				byRoutine[r.RoutineID] = r
			}
			for i := range items {
				run, ok := byRoutine[items[i].BoundRoutineID]
				if !ok {
					continue
				}
				runTime := run.StartedAt.Time
				if run.FinishedAt.Valid {
					runTime = run.FinishedAt.Time
				}
				if items[i].LastRefreshedAt == nil || runTime.After(*items[i].LastRefreshedAt) {
					ts := runTime
					items[i].LastRefreshedAt = &ts
					switch run.Status {
					case "running":
						items[i].RefreshStatus = RefreshStatusRefreshing
					case "failed":
						items[i].RefreshStatus = RefreshStatusFailed
					default:
						items[i].RefreshStatus = RefreshStatusSucceeded
					}
				}
			}
		}
	}
	desktopCount := 0
	for _, w := range items {
		if w.DesktopPinned {
			desktopCount++
		}
	}
	return ListResult{
		Items:              items,
		MaxWidgets:         MaxWidgetsPerOwner,
		MaxDesktopPinned:   MaxDesktopPinnedPerOwner,
		DesktopPinnedCount: desktopCount,
	}, nil
}

// Get returns one pinned live card or Live Panel owned by ownerActorID in tenantID.
func (s *Service) Get(ctx context.Context, tenantID, ownerActorID, widgetID string) (Widget, error) {
	widgetID = strings.TrimSpace(widgetID)
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" || widgetID == "" ||
		!utf8.ValidString(tenantID) || !utf8.ValidString(ownerActorID) || !utf8.ValidString(widgetID) ||
		hasControlRune(tenantID) || hasControlRune(ownerActorID) || hasControlRune(widgetID) {
		return Widget{}, fmt.Errorf("%w: tenant_id, owner_actor_id, and widget_id are required", ErrInvalidInput)
	}
	row, err := s.queries.GetPinnedWidgetByIDForOwner(ctx, store.GetPinnedWidgetByIDForOwnerParams{
		ID:           widgetID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Widget{}, ErrNotFound
	}
	if err != nil {
		return Widget{}, err
	}
	return widgetFromRow(row), nil
}

// ValidateCreateInput validates create fields before confirmation-card creation
// or database persistence so malformed UTF-8, NUL bytes, or control characters
// fail fast with ErrInvalidInput.
func ValidateCreateInput(input CreateInput) error {
	panelKind := PanelKindWidget
	if input.PanelKind != nil {
		var err error
		panelKind, err = ValidatePanelKind(*input.PanelKind)
		if err != nil {
			return err
		}
	} else if input.PanelSpec != nil {
		panelKind = PanelKindLivePanel
	} else if input.Summary != nil && input.Summary.Briefing != nil {
		panelKind = PanelKindBriefing
	}

	sourceRoomID := strings.TrimSpace(input.SourceRoomID)
	sourceMessageID := strings.TrimSpace(input.SourceMessageID)
	if (sourceRoomID == "") != (sourceMessageID == "") {
		return fmt.Errorf("%w: source_room_id and source_message_id must be provided together", ErrInvalidInput)
	}
	if sourceRoomID != "" && (!utf8.ValidString(sourceRoomID) || !utf8.ValidString(sourceMessageID) || hasControlRune(sourceRoomID) || hasControlRune(sourceMessageID)) {
		return fmt.Errorf("%w: source_room_id and source_message_id are invalid", ErrInvalidInput)
	}
	if panelKind != PanelKindLivePanel && (sourceRoomID == "" || sourceMessageID == "") {
		return fmt.Errorf("%w: source_room_id and source_message_id are required", ErrInvalidInput)
	}
	if _, err := validateTitle(input.Title); err != nil {
		return err
	}
	if panelKind == PanelKindLivePanel {
		if input.TemplateKind != nil {
			if _, err := ValidateTemplateKind(*input.TemplateKind); err != nil {
				return err
			}
		}
		if input.PanelSpec != nil {
			if _, _, err := ValidateAndEncodePanelSpec(input.PanelSpec); err != nil {
				return err
			}
		}
	} else {
		if _, err := validateHTMLFragment(input.HTMLFragment); err != nil {
			return err
		}
	}
	if input.SizePreset != nil {
		if _, err := validateSizePreset(*input.SizePreset); err != nil {
			return err
		}
	}
	if _, err := encodeAndValidateSummary(input.Summary); err != nil {
		return err
	}
	if input.BoundRoutineID != nil {
		rid := strings.TrimSpace(*input.BoundRoutineID)
		if rid != "" && (!utf8.ValidString(rid) || hasControlRune(rid) || len(rid) > 128) {
			return fmt.Errorf("%w: bound_routine_id is invalid", ErrInvalidInput)
		}
	}
	return nil
}

// ValidateUpdateInput validates update fields before confirmation-card creation
// or database persistence.
func ValidateUpdateInput(input UpdateInput) error {
	if input.Title == nil && input.SizePreset == nil && input.DesktopPinned == nil &&
		input.Summary == nil && input.DockHome == nil && input.DockSidebar == nil &&
		input.PanelSpec == nil && input.BoundRoutineID == nil && !input.ClearBoundRoutine {
		return fmt.Errorf("%w: at least one updatable field is required", ErrInvalidInput)
	}
	if input.Title != nil {
		if _, err := validateTitle(*input.Title); err != nil {
			return err
		}
	}
	if input.SizePreset != nil {
		if _, err := validateSizePreset(*input.SizePreset); err != nil {
			return err
		}
	}
	if input.Summary != nil {
		if _, err := encodeAndValidateSummary(input.Summary); err != nil {
			return err
		}
	}
	if input.PanelSpec != nil {
		if _, _, err := ValidateAndEncodePanelSpec(input.PanelSpec); err != nil {
			return err
		}
	}
	if input.BoundRoutineID != nil {
		rid := strings.TrimSpace(*input.BoundRoutineID)
		if rid != "" && (!utf8.ValidString(rid) || hasControlRune(rid) || len(rid) > 128) {
			return fmt.Errorf("%w: bound_routine_id is invalid", ErrInvalidInput)
		}
	}
	return nil
}

// Create validates and persists a new pinned live card or Live Panel inside a serialized
// owner transaction so concurrent requests cannot bypass capacity caps.
func (s *Service) Create(ctx context.Context, tenantID, ownerActorID string, input CreateInput) (Widget, error) {
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" ||
		!utf8.ValidString(tenantID) || !utf8.ValidString(ownerActorID) ||
		hasControlRune(tenantID) || hasControlRune(ownerActorID) {
		return Widget{}, fmt.Errorf("%w: tenant_id and owner_actor_id are required", ErrInvalidInput)
	}
	panelKind := PanelKindWidget
	if input.PanelKind != nil {
		var err error
		panelKind, err = ValidatePanelKind(*input.PanelKind)
		if err != nil {
			return Widget{}, err
		}
	} else if input.PanelSpec != nil {
		panelKind = PanelKindLivePanel
	} else if input.Summary != nil && input.Summary.Briefing != nil {
		panelKind = PanelKindBriefing
	}

	sourceRoomID := strings.TrimSpace(input.SourceRoomID)
	sourceMessageID := strings.TrimSpace(input.SourceMessageID)
	if (sourceRoomID == "") != (sourceMessageID == "") {
		return Widget{}, fmt.Errorf("%w: source_room_id and source_message_id must be provided together", ErrInvalidInput)
	}
	if sourceRoomID != "" && (!utf8.ValidString(sourceRoomID) || !utf8.ValidString(sourceMessageID) || hasControlRune(sourceRoomID) || hasControlRune(sourceMessageID)) {
		return Widget{}, fmt.Errorf("%w: source_room_id and source_message_id are invalid", ErrInvalidInput)
	}
	if panelKind != PanelKindLivePanel && (sourceRoomID == "" || sourceMessageID == "") {
		return Widget{}, fmt.Errorf("%w: source_room_id and source_message_id are required", ErrInvalidInput)
	}

	title, err := validateTitle(input.Title)
	if err != nil {
		return Widget{}, err
	}
	templateKind := TemplateKindCustom
	if input.TemplateKind != nil {
		templateKind, err = ValidateTemplateKind(*input.TemplateKind)
		if err != nil {
			return Widget{}, err
		}
	}

	var (
		htmlFragment   string
		panelSpecBytes = []byte("{}")
		normalizedSpec *LivePanelSpec
		summaryInput   = input.Summary
		now            = s.now()
		refreshedAt    pgtype.Timestamptz
		refreshStatus  = RefreshStatusIdle
	)

	if panelKind == PanelKindLivePanel {
		specToUse := input.PanelSpec
		if specToUse == nil {
			specToUse = BuildTemplateSpec(templateKind, "", now)
		}
		if specToUse.TemplateKind == "" {
			specToUse.TemplateKind = templateKind
		} else {
			templateKind = specToUse.TemplateKind
		}
		panelSpecBytes, normalizedSpec, err = ValidateAndEncodePanelSpec(specToUse)
		if err != nil {
			return Widget{}, err
		}
		htmlFragment = RenderPanelSpecHTML(title, normalizedSpec)
		if _, err := validateHTMLFragment(htmlFragment); err != nil {
			return Widget{}, err
		}
		refreshedAt = pgtype.Timestamptz{Time: now, Valid: true}
		refreshStatus = RefreshStatusSucceeded
		if summaryInput == nil {
			derived := BuildSummaryFromPanelSpec(normalizedSpec, &now)
			summaryInput = &derived
		}
	} else {
		htmlFragment, err = validateHTMLFragment(input.HTMLFragment)
		if err != nil {
			return Widget{}, err
		}
	}

	sizePreset := SizePresetCompact
	if panelKind == PanelKindLivePanel {
		sizePreset = SizePresetMedium
	}
	if input.SizePreset != nil {
		sizePreset, err = validateSizePreset(*input.SizePreset)
		if err != nil {
			return Widget{}, err
		}
	}
	summaryBytes, err := encodeAndValidateSummary(summaryInput)
	if err != nil {
		return Widget{}, err
	}
	desktopPinned := false
	if input.DesktopPinned != nil {
		desktopPinned = *input.DesktopPinned
	}
	dockHome := false
	if input.DockHome != nil {
		dockHome = *input.DockHome
	}
	dockSidebar := false
	if input.DockSidebar != nil {
		dockSidebar = *input.DockSidebar
	}
	boundRoutineID := ""
	if input.BoundRoutineID != nil {
		boundRoutineID = strings.TrimSpace(*input.BoundRoutineID)
		if boundRoutineID != "" && (!utf8.ValidString(boundRoutineID) || hasControlRune(boundRoutineID) || len(boundRoutineID) > 128) {
			return Widget{}, fmt.Errorf("%w: bound_routine_id is invalid", ErrInvalidInput)
		}
	}

	var created Widget
	err = s.inTx(ctx, func(q Queries) error {
		if err := q.LockPinnedWidgetsOwner(ctx, store.LockPinnedWidgetsOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}
		if sourceRoomID != "" && sourceMessageID != "" {
			if _, err := q.HasPinnedWidgetSourceAccess(ctx, store.HasPinnedWidgetSourceAccessParams{
				TenantID:        tenantID,
				OwnerActorID:    ownerActorID,
				SourceRoomID:    sourceRoomID,
				SourceMessageID: sourceMessageID,
			}); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return ErrSourceNotFound
				}
				return err
			}
		}
		if boundRoutineID != "" {
			if _, err := q.HasPinnedWidgetRoutineAccess(ctx, store.HasPinnedWidgetRoutineAccessParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
				RoutineID:    boundRoutineID,
			}); err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					return ErrRoutineNotFound
				}
				return err
			}
		}
		if input.Summary != nil && input.Summary.Briefing != nil {
			b := input.Summary.Briefing
			if err := checkRooms(ctx, q, tenantID, ownerActorID, sourceRoomID, b); err != nil {
				return err
			}
			htmlFragment = "<div></div>"
			panelKind = PanelKindBriefing
			// Re-dragging the same message opens the existing card without overwriting edits.
			rows, err := q.ListPinnedWidgetsByOwner(ctx, store.ListPinnedWidgetsByOwnerParams{TenantID: tenantID, OwnerActorID: ownerActorID, LimitRows: MaxWidgetsPerOwner})
			if err != nil {
				return err
			}
			for _, row := range rows {
				w := widgetFromRow(row)
				if w.SourceMessageID == sourceMessageID && w.Summary.Briefing != nil {
					if err := checkRooms(ctx, q, tenantID, ownerActorID, sourceRoomID, w.Summary.Briefing); err != nil {
						return err
					}
					created = w
					return nil
				}
			}
		}
		total, err := q.CountPinnedWidgetsByOwner(ctx, store.CountPinnedWidgetsByOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if err != nil {
			return err
		}
		if total >= MaxWidgetsPerOwner {
			return ErrWidgetLimitReached
		}
		if desktopPinned {
			pinnedCount, err := q.CountDesktopPinnedWidgetsByOwner(ctx, store.CountDesktopPinnedWidgetsByOwnerParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
			})
			if err != nil {
				return err
			}
			if pinnedCount >= MaxDesktopPinnedPerOwner {
				return ErrDesktopPinLimitReached
			}
		}
		row, err := q.InsertPinnedWidget(ctx, store.InsertPinnedWidgetParams{
			ID:               s.newID(),
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			SourceRoomID:     nullableText(sourceRoomID),
			SourceMessageID:  nullableText(sourceMessageID),
			Title:            title,
			HtmlFragment:     htmlFragment,
			SummaryJson:      summaryBytes,
			SizePreset:       sizePreset,
			DesktopPinned:    desktopPinned,
			PanelKind:        panelKind,
			TemplateKind:     templateKind,
			DockHome:         dockHome,
			DockSidebar:      dockSidebar,
			PanelSpecJson:    panelSpecBytes,
			BoundRoutineID:   nullableText(boundRoutineID),
			LastRefreshedAt:  refreshedAt,
			RefreshStatus:    refreshStatus,
			RefreshErrorCode: "",
		})
		if err != nil {
			return mapPinnedWidgetDBError(err)
		}
		created = widgetFromRow(row)
		return nil
	})
	if err != nil {
		return Widget{}, err
	}
	return created, nil
}

// Update modifies metadata, docking surfaces, panel_spec, bound Automation, or Desktop pin state.
func (s *Service) Update(ctx context.Context, tenantID, ownerActorID, widgetID string, input UpdateInput) (Widget, error) {
	widgetID = strings.TrimSpace(widgetID)
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" || widgetID == "" ||
		!utf8.ValidString(tenantID) || !utf8.ValidString(ownerActorID) || !utf8.ValidString(widgetID) ||
		hasControlRune(tenantID) || hasControlRune(ownerActorID) || hasControlRune(widgetID) {
		return Widget{}, fmt.Errorf("%w: tenant_id, owner_actor_id, and widget_id are required", ErrInvalidInput)
	}
	if err := ValidateUpdateInput(input); err != nil {
		return Widget{}, err
	}
	var nextTitle string
	var err error
	if input.Title != nil {
		nextTitle, err = validateTitle(*input.Title)
		if err != nil {
			return Widget{}, err
		}
	}
	var nextPreset string
	if input.SizePreset != nil {
		nextPreset, err = validateSizePreset(*input.SizePreset)
		if err != nil {
			return Widget{}, err
		}
	}
	var nextSummaryBytes []byte
	if input.Summary != nil {
		nextSummaryBytes, err = encodeAndValidateSummary(input.Summary)
		if err != nil {
			return Widget{}, err
		}
	}
	var nextPanelSpecBytes []byte
	var nextNormalizedSpec *LivePanelSpec
	if input.PanelSpec != nil {
		nextPanelSpecBytes, nextNormalizedSpec, err = ValidateAndEncodePanelSpec(input.PanelSpec)
		if err != nil {
			return Widget{}, err
		}
	}

	var updated Widget
	err = s.inTx(ctx, func(q Queries) error {
		if err := q.LockPinnedWidgetsOwner(ctx, store.LockPinnedWidgetsOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}
		existing, err := q.GetPinnedWidgetByIDForOwner(ctx, store.GetPinnedWidgetByIDForOwnerParams{
			ID:           widgetID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			return err
		}
		w := widgetFromRow(existing)
		if err := checkVersion(w, input.ExpectedUpdatedAt); err != nil {
			return err
		}
		if input.Summary != nil && (input.Summary.Briefing != nil) != (w.Summary.Briefing != nil) {
			return ErrConflict
		}
		if b := w.Summary.Briefing; b != nil {
			if err := checkRooms(ctx, q, tenantID, ownerActorID, w.SourceRoomID, b); err != nil {
				return err
			}
			if input.Summary != nil {
				if err := checkRooms(ctx, q, tenantID, ownerActorID, w.SourceRoomID, input.Summary.Briefing); err != nil {
					return err
				}
			}
		}

		title := existing.Title
		if input.Title != nil {
			title = nextTitle
		}
		preset := existing.SizePreset
		if input.SizePreset != nil {
			preset = nextPreset
		}
		desktopPinned := existing.DesktopPinned
		if input.DesktopPinned != nil {
			desktopPinned = *input.DesktopPinned
		}
		if desktopPinned && !existing.DesktopPinned {
			pinnedCount, err := q.CountDesktopPinnedWidgetsByOwner(ctx, store.CountDesktopPinnedWidgetsByOwnerParams{
				TenantID:     tenantID,
				OwnerActorID: ownerActorID,
			})
			if err != nil {
				return err
			}
			if pinnedCount >= MaxDesktopPinnedPerOwner {
				return ErrDesktopPinLimitReached
			}
		}
		dockHome := existing.DockHome
		if input.DockHome != nil {
			dockHome = *input.DockHome
		}
		dockSidebar := existing.DockSidebar
		if input.DockSidebar != nil {
			dockSidebar = *input.DockSidebar
		}
		panelKind := existing.PanelKind
		if panelKind == "" {
			panelKind = PanelKindWidget
		}
		templateKind := existing.TemplateKind
		if templateKind == "" {
			templateKind = TemplateKindCustom
		}
		panelSpecBytes := existing.PanelSpecJson
		if len(panelSpecBytes) == 0 {
			panelSpecBytes = []byte("{}")
		}
		htmlFragment := existing.HtmlFragment
		summaryBytes := existing.SummaryJson
		if len(summaryBytes) == 0 {
			summaryBytes = []byte("{}")
		}
		if nextNormalizedSpec != nil {
			panelKind = PanelKindLivePanel
			templateKind = nextNormalizedSpec.TemplateKind
			panelSpecBytes = nextPanelSpecBytes
			htmlFragment = RenderPanelSpecHTML(title, nextNormalizedSpec)
			if _, err := validateHTMLFragment(htmlFragment); err != nil {
				return err
			}
			if input.Summary == nil {
				derived := BuildSummaryFromPanelSpec(nextNormalizedSpec, w.LastRefreshedAt)
				if b, sErr := encodeAndValidateSummary(&derived); sErr == nil {
					summaryBytes = b
				}
			}
		} else if panelKind == PanelKindLivePanel && input.Title != nil && w.PanelSpec != nil {
			htmlFragment = RenderPanelSpecHTML(title, w.PanelSpec)
			if _, err := validateHTMLFragment(htmlFragment); err != nil {
				return err
			}
		}
		if input.Summary != nil {
			summaryBytes = nextSummaryBytes
		}

		boundRoutine := existing.BoundRoutineID
		if input.ClearBoundRoutine {
			boundRoutine = pgtype.Text{}
		} else if input.BoundRoutineID != nil {
			rid := strings.TrimSpace(*input.BoundRoutineID)
			if rid == "" {
				boundRoutine = pgtype.Text{}
			} else {
				if _, err := q.HasPinnedWidgetRoutineAccess(ctx, store.HasPinnedWidgetRoutineAccessParams{
					TenantID:     tenantID,
					OwnerActorID: ownerActorID,
					RoutineID:    rid,
				}); err != nil {
					if errors.Is(err, pgx.ErrNoRows) {
						return ErrRoutineNotFound
					}
					return err
				}
				boundRoutine = nullableText(rid)
			}
		}

		row, err := q.UpdatePinnedWidget(ctx, store.UpdatePinnedWidgetParams{
			ID:               widgetID,
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			Title:            title,
			HtmlFragment:     htmlFragment,
			SizePreset:       preset,
			DesktopPinned:    desktopPinned,
			SummaryJson:      summaryBytes,
			PanelKind:        panelKind,
			TemplateKind:     templateKind,
			DockHome:         dockHome,
			DockSidebar:      dockSidebar,
			PanelSpecJson:    panelSpecBytes,
			BoundRoutineID:   boundRoutine,
			LastRefreshedAt:  existing.LastRefreshedAt,
			RefreshStatus:    fallbackStr(existing.RefreshStatus, RefreshStatusIdle),
			RefreshErrorCode: existing.RefreshErrorCode,
		})
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			return mapPinnedWidgetDBError(err)
		}
		updated = widgetFromRow(row)
		return nil
	})
	if err != nil {
		return Widget{}, err
	}
	return updated, nil
}

// Delete removes one pinned live card or Live Panel owned by ownerActorID in tenantID.
func (s *Service) Delete(ctx context.Context, tenantID, ownerActorID, widgetID string, expected *time.Time) error {
	widgetID = strings.TrimSpace(widgetID)
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" || widgetID == "" ||
		!utf8.ValidString(tenantID) || !utf8.ValidString(ownerActorID) || !utf8.ValidString(widgetID) ||
		hasControlRune(tenantID) || hasControlRune(ownerActorID) || hasControlRune(widgetID) {
		return fmt.Errorf("%w: tenant_id, owner_actor_id, and widget_id are required", ErrInvalidInput)
	}
	return s.inTx(ctx, func(q Queries) error {
		if err := q.LockPinnedWidgetsOwner(ctx, store.LockPinnedWidgetsOwnerParams{TenantID: tenantID, OwnerActorID: ownerActorID}); err != nil {
			return err
		}
		row, err := q.GetPinnedWidgetByIDForOwner(ctx, store.GetPinnedWidgetByIDForOwnerParams{TenantID: tenantID, OwnerActorID: ownerActorID, ID: widgetID})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if err := checkVersion(widgetFromRow(row), expected); err != nil {
			return err
		}
		affected, err := q.DeletePinnedWidget(ctx, store.DeletePinnedWidgetParams{
			ID:           widgetID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if err != nil {
			return err
		}
		if affected == 0 {
			return ErrNotFound
		}
		return nil
	})
}

func validateTitle(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	if !utf8.ValidString(trimmed) || hasControlRune(trimmed) {
		return "", fmt.Errorf("%w: title contains invalid characters", ErrInvalidInput)
	}
	if utf8.RuneCountInString(trimmed) > MaxTitleRunes {
		return "", fmt.Errorf("%w: title exceeds %d characters", ErrInvalidInput, MaxTitleRunes)
	}
	return trimmed, nil
}

func validateHTMLFragment(raw string) (string, error) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, '\x00') {
		return "", fmt.Errorf("%w: html_fragment must be valid UTF-8 without NUL bytes", ErrInvalidInput)
	}
	if strings.TrimSpace(raw) == "" {
		return "", fmt.Errorf("%w: html_fragment is required", ErrInvalidInput)
	}
	if len(raw) > MaxHTMLFragmentBytes {
		return "", fmt.Errorf("%w: exceeds %d bytes", ErrPayloadTooLarge, MaxHTMLFragmentBytes)
	}
	return raw, nil
}

func validateSizePreset(raw string) (string, error) {
	switch raw {
	case SizePresetCompact, SizePresetMedium, SizePresetWide:
		return raw, nil
	default:
		return "", fmt.Errorf("%w: size_preset must be compact, medium, or wide", ErrInvalidInput)
	}
}

func validateMetricTone(raw string) (string, error) {
	switch raw {
	case "", "neutral", "positive", "warning", "danger":
		return raw, nil
	default:
		return "", fmt.Errorf("%w: metric tone must be neutral, positive, warning, or danger", ErrInvalidInput)
	}
}

func encodeAndValidateSummary(summary *Summary) ([]byte, error) {
	if summary == nil {
		return []byte("{}"), nil
	}
	if b := summary.Briefing; b != nil {
		if err := b.validate(); err != nil {
			return nil, err
		}
		if summary.Headline != "" || len(summary.Metrics) > 0 || summary.UpdatedLabel != "" {
			return nil, ErrInvalidInput
		}
	}
	normalized := Summary{
		Briefing:     summary.Briefing,
		Headline:     strings.TrimSpace(summary.Headline),
		UpdatedLabel: strings.TrimSpace(summary.UpdatedLabel),
	}
	if !utf8.ValidString(normalized.Headline) || hasControlRune(normalized.Headline) || utf8.RuneCountInString(normalized.Headline) > MaxSummaryHeadlineRunes {
		return nil, fmt.Errorf("%w: summary_json.headline is invalid or exceeds %d characters", ErrInvalidInput, MaxSummaryHeadlineRunes)
	}
	if !utf8.ValidString(normalized.UpdatedLabel) || hasControlRune(normalized.UpdatedLabel) || utf8.RuneCountInString(normalized.UpdatedLabel) > MaxSummaryUpdatedLabelRunes {
		return nil, fmt.Errorf("%w: summary_json.updated_label is invalid or exceeds %d characters", ErrInvalidInput, MaxSummaryUpdatedLabelRunes)
	}
	if len(summary.Metrics) > MaxSummaryMetrics {
		return nil, fmt.Errorf("%w: summary_json.metrics supports at most %d entries", ErrInvalidInput, MaxSummaryMetrics)
	}
	if len(summary.Metrics) > 0 {
		normalized.Metrics = make([]SummaryMetric, 0, len(summary.Metrics))
		for _, m := range summary.Metrics {
			label := strings.TrimSpace(m.Label)
			value := strings.TrimSpace(m.Value)
			if label == "" || value == "" || hasControlRune(label) || hasControlRune(value) ||
				!utf8.ValidString(label) || !utf8.ValidString(value) ||
				utf8.RuneCountInString(label) > MaxSummaryLabelRunes ||
				utf8.RuneCountInString(value) > MaxSummaryValueRunes {
				return nil, fmt.Errorf("%w: summary_json.metrics entry is invalid", ErrInvalidInput)
			}
			tone, err := validateMetricTone(strings.TrimSpace(m.Tone))
			if err != nil {
				return nil, err
			}
			normalized.Metrics = append(normalized.Metrics, SummaryMetric{
				Label: label,
				Value: value,
				Tone:  tone,
			})
		}
	}
	raw, err := json.Marshal(normalized)
	if err != nil {
		return nil, err
	}
	if len(raw) > MaxSummaryJSONBytes {
		return nil, fmt.Errorf("%w: summary_json exceeds %d bytes", ErrInvalidInput, MaxSummaryJSONBytes)
	}
	if findings := agentpackage.ScanContent("summary_json", string(raw)); len(findings) > 0 {
		return nil, ErrSensitiveSummary
	}
	return raw, nil
}

func hasControlRune(value string) bool {
	for _, r := range value {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func nullableText(value string) pgtype.Text {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: trimmed, Valid: true}
}

func textValue(t pgtype.Text) string {
	if !t.Valid {
		return ""
	}
	return t.String
}

func getOwnedWidget(ctx context.Context, q Queries, tenantID, ownerActorID, widgetID string) (store.PinnedWidget, error) {
	row, err := q.GetPinnedWidgetByIDForOwner(ctx, store.GetPinnedWidgetByIDForOwnerParams{
		ID:           widgetID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.PinnedWidget{}, ErrNotFound
	}
	return row, err
}

func fallbackStr(val, fallback string) string {
	if strings.TrimSpace(val) == "" {
		return fallback
	}
	return val
}

func widgetFromRow(row store.PinnedWidget) Widget {
	var summary Summary
	if len(row.SummaryJson) > 0 {
		_ = json.Unmarshal(row.SummaryJson, &summary)
	}
	var spec *LivePanelSpec
	if len(row.PanelSpecJson) > 2 {
		var parsed LivePanelSpec
		if json.Unmarshal(row.PanelSpecJson, &parsed) == nil && len(parsed.Blocks) > 0 {
			spec = &parsed
		}
	}
	var refreshedAt *time.Time
	if row.LastRefreshedAt.Valid {
		ts := row.LastRefreshedAt.Time
		refreshedAt = &ts
	}
	panelKind := fallbackStr(row.PanelKind, PanelKindWidget)
	if panelKind == PanelKindWidget && summary.Briefing != nil {
		panelKind = PanelKindBriefing
	}
	return Widget{
		ID:               row.ID,
		TenantID:         row.TenantID,
		OwnerActorID:     row.OwnerActorID,
		SourceRoomID:     textValue(row.SourceRoomID),
		SourceMessageID:  textValue(row.SourceMessageID),
		Title:            row.Title,
		HTMLFragment:     row.HtmlFragment,
		Summary:          summary,
		SizePreset:       row.SizePreset,
		DesktopPinned:    row.DesktopPinned,
		PanelKind:        panelKind,
		TemplateKind:     fallbackStr(row.TemplateKind, TemplateKindCustom),
		DockHome:         row.DockHome,
		DockSidebar:      row.DockSidebar,
		PanelSpec:        spec,
		BoundRoutineID:   textValue(row.BoundRoutineID),
		LastRefreshedAt:  refreshedAt,
		RefreshStatus:    fallbackStr(row.RefreshStatus, RefreshStatusIdle),
		RefreshErrorCode: row.RefreshErrorCode,
		CreatedAt:        row.CreatedAt.Time,
		UpdatedAt:        row.UpdatedAt.Time,
	}
}

func mapPinnedWidgetDBError(err error) error {
	if err == nil {
		return nil
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23514" {
		switch pgErr.ConstraintName {
		case "pinned_widgets_panel_spec_json_check",
			"pinned_widgets_html_bytes_check",
			"pinned_widgets_summary_json_check",
			"live_panel_shares_snapshot_spec_check",
			"live_panel_shares_snapshot_html_bytes_check":
			return fmt.Errorf("%w: %s", ErrPayloadTooLarge, pgErr.ConstraintName)
		}
	}
	return err
}
