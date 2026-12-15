package pinnedwidget

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// GenerateLivePanel creates a persistent Live Panel from one of the 4 built-in templates or a natural-language prompt.
func (s *Service) GenerateLivePanel(
	ctx context.Context,
	tenantID, ownerActorID string,
	input GenerateInput,
	completer agentpackage.PreviewCompleter,
) (Widget, error) {
	prompt := sanitizeMultilineText(input.Prompt, 1000)
	if prompt != "" {
		if findings := scanLivePanelSecrets("generate:prompt", prompt); len(findings) > 0 {
			return Widget{}, &SecretBlockedError{Findings: findings}
		}
	}
	rawTemplate := strings.TrimSpace(input.TemplateKind)
	templateKind := TemplateKindCustom
	if rawTemplate != "" && rawTemplate != "auto" {
		var err error
		templateKind, err = ValidateTemplateKind(rawTemplate)
		if err != nil {
			return Widget{}, err
		}
	}

	var spec *LivePanelSpec
	generatedTitle := ""
	if prompt != "" && completer != nil {
		if llmSpec, llmTitle, ok := TryLocalModelGenerateSpec(ctx, completer, templateKind, prompt); ok {
			spec = llmSpec
			generatedTitle = llmTitle
		}
	}
	if spec == nil {
		spec = BuildTemplateSpec(templateKind, prompt, s.now())
	}
	title := strings.TrimSpace(input.Title)
	if title == "" {
		if generatedTitle != "" {
			title = generatedTitle
		} else if prompt != "" && templateKind == TemplateKindCustom {
			title = truncateRunes(prompt, 72)
		} else {
			title = DefaultTitleForTemplate(spec.TemplateKind)
		}
	}
	panelKind := PanelKindLivePanel
	tpl := spec.TemplateKind
	dockHome := input.DockHome
	dockSidebar := input.DockSidebar
	desktopPinned := input.DesktopPinned
	var boundRoutine *string
	if strings.TrimSpace(input.BoundRoutineID) != "" {
		r := strings.TrimSpace(input.BoundRoutineID)
		boundRoutine = &r
	}
	return s.Create(ctx, tenantID, ownerActorID, CreateInput{
		SourceRoomID:    strings.TrimSpace(input.SourceRoomID),
		SourceMessageID: strings.TrimSpace(input.SourceMessageID),
		Title:           title,
		SizePreset:      input.SizePreset,
		DesktopPinned:   &desktopPinned,
		PanelKind:       &panelKind,
		TemplateKind:    &tpl,
		DockHome:        &dockHome,
		DockSidebar:     &dockSidebar,
		PanelSpec:       spec,
		BoundRoutineID:  boundRoutine,
	})
}

// ReplyBlock applies a surgical single-block revision or data drilldown on a Live Panel
// while guaranteeing sibling blocks and their historical state remain untouched.
func (s *Service) ReplyBlock(
	ctx context.Context,
	tenantID, ownerActorID, widgetID string,
	input BlockReplyInput,
	completer agentpackage.PreviewCompleter,
) (Widget, LivePanelBlockReply, bool, error) {
	widgetID = strings.TrimSpace(widgetID)
	if strings.TrimSpace(tenantID) == "" || strings.TrimSpace(ownerActorID) == "" || widgetID == "" {
		return Widget{}, LivePanelBlockReply{}, false, fmt.Errorf("%w: tenant_id, owner_actor_id, and widget_id are required", ErrInvalidInput)
	}
	if input.ExpectedUpdatedAt.IsZero() {
		return Widget{}, LivePanelBlockReply{}, false, fmt.Errorf("%w: expected_updated_at is required", ErrInvalidInput)
	}

	// Read current widget outside tx so any optional local model call never holds a DB lock.
	current, err := s.Get(ctx, tenantID, ownerActorID, widgetID)
	if err != nil {
		return Widget{}, LivePanelBlockReply{}, false, err
	}
	if !current.UpdatedAt.Equal(input.ExpectedUpdatedAt) {
		return Widget{}, LivePanelBlockReply{}, false, ErrConflict
	}
	if current.PanelSpec == nil {
		return Widget{}, LivePanelBlockReply{}, false, ErrBlockNotFound
	}

	replyID := ids.New("lprep")
	nextSpec, reply, revised, err := ApplyBlockReply(ctx, current.PanelSpec, current.Title, input, completer, replyID, s.now())
	if err != nil {
		return Widget{}, LivePanelBlockReply{}, false, err
	}
	specBytes, normalizedSpec, err := ValidateAndEncodePanelSpec(nextSpec)
	if err != nil {
		return Widget{}, LivePanelBlockReply{}, false, err
	}
	htmlFragment := RenderPanelSpecHTML(current.Title, normalizedSpec)
	if _, err := validateHTMLFragment(htmlFragment); err != nil {
		return Widget{}, LivePanelBlockReply{}, false, err
	}
	derivedSummary := BuildSummaryFromPanelSpec(normalizedSpec, current.LastRefreshedAt)
	summaryBytes, err := encodeAndValidateSummary(&derivedSummary)
	if err != nil {
		return Widget{}, LivePanelBlockReply{}, false, err
	}

	var updated Widget
	err = s.inTx(ctx, func(q Queries) error {
		if err := q.LockPinnedWidgetsOwner(ctx, store.LockPinnedWidgetsOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}
		existing, err := getOwnedWidget(ctx, q, tenantID, ownerActorID, widgetID)
		if err != nil {
			return err
		}
		if !existing.UpdatedAt.Time.Equal(input.ExpectedUpdatedAt) {
			return ErrConflict
		}
		row, err := q.UpdatePinnedWidget(ctx, store.UpdatePinnedWidgetParams{
			ID:               widgetID,
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			Title:            existing.Title,
			HtmlFragment:     htmlFragment,
			SizePreset:       existing.SizePreset,
			DesktopPinned:    existing.DesktopPinned,
			SummaryJson:      summaryBytes,
			PanelKind:        PanelKindLivePanel,
			TemplateKind:     normalizedSpec.TemplateKind,
			DockHome:         existing.DockHome,
			DockSidebar:      existing.DockSidebar,
			PanelSpecJson:    specBytes,
			BoundRoutineID:   existing.BoundRoutineID,
			LastRefreshedAt:  existing.LastRefreshedAt,
			RefreshStatus:    fallbackStr(existing.RefreshStatus, RefreshStatusIdle),
			RefreshErrorCode: existing.RefreshErrorCode,
		})
		if err != nil {
			return mapPinnedWidgetDBError(err)
		}
		updated = widgetFromRow(row)
		return nil
	})
	if err != nil {
		return Widget{}, LivePanelBlockReply{}, false, err
	}
	return updated, reply, revised, nil
}

// MarkRefreshed persists a refreshed Live Panel spec, freshness timestamp, and refresh status.
func (s *Service) MarkRefreshed(
	ctx context.Context,
	tenantID, ownerActorID, widgetID string,
	expectedUpdatedAt time.Time,
	status, errCode string,
	updatedSpec *LivePanelSpec,
) (Widget, error) {
	widgetID = strings.TrimSpace(widgetID)
	if !isValidPinnedWidgetID(tenantID) || !isValidPinnedWidgetID(ownerActorID) || !isValidPinnedWidgetID(widgetID) {
		return Widget{}, fmt.Errorf("%w: tenant_id, owner_actor_id, and widget_id are invalid", ErrInvalidInput)
	}
	now := s.now()
	var updated Widget
	err := s.inTx(ctx, func(q Queries) error {
		if err := q.LockPinnedWidgetsOwner(ctx, store.LockPinnedWidgetsOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}
		existing, err := getOwnedWidget(ctx, q, tenantID, ownerActorID, widgetID)
		if err != nil {
			return err
		}
		if !expectedUpdatedAt.IsZero() && !existing.UpdatedAt.Time.Equal(expectedUpdatedAt) {
			return ErrConflict
		}
		w := widgetFromRow(existing)
		specBytes := existing.PanelSpecJson
		htmlFragment := existing.HtmlFragment
		summaryBytes := existing.SummaryJson
		templateKind := fallbackStr(existing.TemplateKind, TemplateKindCustom)
		if updatedSpec != nil {
			var norm *LivePanelSpec
			specBytes, norm, err = ValidateAndEncodePanelSpec(updatedSpec)
			if err != nil {
				return err
			}
			templateKind = norm.TemplateKind
			htmlFragment = RenderPanelSpecHTML(existing.Title, norm)
			if _, err := validateHTMLFragment(htmlFragment); err != nil {
				return err
			}
			derived := BuildSummaryFromPanelSpec(norm, &now)
			summaryBytes, err = encodeAndValidateSummary(&derived)
			if err != nil {
				return err
			}
		} else if w.PanelSpec != nil {
			derived := BuildSummaryFromPanelSpec(w.PanelSpec, &now)
			if b, sErr := encodeAndValidateSummary(&derived); sErr == nil {
				summaryBytes = b
			}
		}
		row, err := q.UpdatePinnedWidget(ctx, store.UpdatePinnedWidgetParams{
			ID:               widgetID,
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			Title:            existing.Title,
			HtmlFragment:     htmlFragment,
			SizePreset:       existing.SizePreset,
			DesktopPinned:    existing.DesktopPinned,
			SummaryJson:      summaryBytes,
			PanelKind:        fallbackStr(existing.PanelKind, PanelKindLivePanel),
			TemplateKind:     templateKind,
			DockHome:         existing.DockHome,
			DockSidebar:      existing.DockSidebar,
			PanelSpecJson:    specBytes,
			BoundRoutineID:   existing.BoundRoutineID,
			LastRefreshedAt:  pgtype.Timestamptz{Time: now, Valid: true},
			RefreshStatus:    fallbackStr(status, RefreshStatusSucceeded),
			RefreshErrorCode: truncateRunes(errCode, 64),
		})
		if err != nil {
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

// CreateShare creates a secret-scanned, zero-credential Public Garden snapshot share for a Live Panel.
func (s *Service) CreateShare(
	ctx context.Context,
	tenantID, ownerActorID, widgetID string,
	input CreateShareInput,
) (PanelShare, error) {
	w, err := s.Get(ctx, tenantID, ownerActorID, widgetID)
	if err != nil {
		return PanelShare{}, err
	}
	title := strings.TrimSpace(input.Title)
	if title == "" {
		title = w.Title
	}
	title, err = validateTitle(title)
	if err != nil {
		return PanelShare{}, err
	}
	desc := strings.TrimSpace(input.Description)
	if err := validateMultilineField("share.description", desc, MaxShareDescription); err != nil {
		return PanelShare{}, err
	}
	baseSpec := w.PanelSpec
	if baseSpec == nil {
		baseSpec = BuildTemplateSpec(TemplateKindCustom, w.Summary.Headline, s.now())
	}
	sanitizedSpec, findings := SanitizePanelSpecForShare(title, desc, baseSpec)
	if len(findings) > 0 {
		return PanelShare{}, &SecretBlockedError{Findings: findings}
	}
	specBytes, err := json.Marshal(sanitizedSpec)
	if err != nil {
		return PanelShare{}, err
	}
	if len(specBytes) > MaxPanelSpecJSONBytes || estimatePGJSONBTextBytes(specBytes) > MaxPanelSpecJSONBytes {
		return PanelShare{}, fmt.Errorf("%w: share snapshot spec exceeds %d bytes", ErrPayloadTooLarge, MaxPanelSpecJSONBytes)
	}
	snapshotHTML := RenderPanelSpecHTML(title, sanitizedSpec)
	if _, err := validateHTMLFragment(snapshotHTML); err != nil {
		return PanelShare{}, err
	}
	if htmlFindings := scanLivePanelSecrets("share:html", snapshotHTML); len(htmlFindings) > 0 {
		return PanelShare{}, &SecretBlockedError{Findings: htmlFindings}
	}
	token, tokenHash, err := NewLivePanelShareToken()
	if err != nil {
		return PanelShare{}, err
	}
	var share PanelShare
	err = s.inTx(ctx, func(q Queries) error {
		if err := q.LockPinnedWidgetsOwner(ctx, store.LockPinnedWidgetsOwnerParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); err != nil {
			return err
		}
		existingShares, err := q.ListLivePanelSharesByWidget(ctx, store.ListLivePanelSharesByWidgetParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			WidgetID:     w.ID,
		})
		if err != nil {
			return err
		}
		if len(existingShares) >= MaxActiveSharesPerWidget {
			return ErrShareLimitReached
		}
		row, err := q.InsertLivePanelShare(ctx, store.InsertLivePanelShareParams{
			ID:                   ids.New("lpshare"),
			TenantID:             tenantID,
			WidgetID:             w.ID,
			OwnerActorID:         ownerActorID,
			TokenHash:            tokenHash,
			Title:                title,
			Description:          desc,
			SnapshotSpecJson:     specBytes,
			SnapshotHtml:         snapshotHTML,
			CompanionSlug:        truncateRunes(strings.TrimSpace(input.CompanionSlug), 160),
			CompanionPublicUrl:   truncateRunes(strings.TrimSpace(input.CompanionPublicURL), 1024),
			AllowTeamLiveRefresh: input.AllowTeamLiveRefresh,
		})
		if err != nil {
			return mapPinnedWidgetDBError(err)
		}
		share = shareFromRow(row)
		share.ShareToken = token
		return nil
	})
	if err != nil {
		return PanelShare{}, err
	}
	return share, nil
}

// ListShares returns active Public Garden shares for one Live Panel owned by ownerActorID.
func (s *Service) ListShares(ctx context.Context, tenantID, ownerActorID, widgetID string) ([]PanelShare, error) {
	if _, err := s.Get(ctx, tenantID, ownerActorID, widgetID); err != nil {
		return nil, err
	}
	rows, err := s.queries.ListLivePanelSharesByWidget(ctx, store.ListLivePanelSharesByWidgetParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		WidgetID:     widgetID,
	})
	if err != nil {
		return nil, err
	}
	items := make([]PanelShare, 0, len(rows))
	for _, r := range rows {
		items = append(items, shareFromRow(r))
	}
	return items, nil
}

// RevokeShare revokes an active share link owned by ownerActorID.
func (s *Service) RevokeShare(ctx context.Context, tenantID, ownerActorID, widgetID, shareID string) error {
	widgetID = strings.TrimSpace(widgetID)
	shareID = strings.TrimSpace(shareID)
	if !isValidPinnedWidgetID(tenantID) || !isValidPinnedWidgetID(ownerActorID) || !isValidPinnedWidgetID(widgetID) || !isValidPinnedWidgetID(shareID) {
		return fmt.Errorf("%w: invalid widget_id or share_id", ErrInvalidInput)
	}
	affected, err := s.queries.RevokeLivePanelShare(ctx, store.RevokeLivePanelShareParams{
		ID:           shareID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		WidgetID:     widgetID,
	})
	if err != nil {
		return err
	}
	if affected == 0 {
		return ErrShareNotFound
	}
	return nil
}

func isValidPinnedWidgetID(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return trimmed != "" && len(trimmed) <= 128 && utf8.ValidString(trimmed) && !hasControlRune(trimmed)
}

// ReadShareByToken looks up an active Public Garden share by opaque token and returns both frozen snapshot and live source.
func (s *Service) ReadShareByToken(ctx context.Context, token string) (SharedPanelRecord, error) {
	tokenHash, err := HashLivePanelShareToken(token)
	if err != nil {
		return SharedPanelRecord{}, err
	}
	row, err := s.queries.GetActiveLivePanelShareByTokenHash(ctx, tokenHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return SharedPanelRecord{}, ErrShareNotFound
	}
	if err != nil {
		return SharedPanelRecord{}, err
	}
	var snapSpec *LivePanelSpec
	if len(row.SnapshotSpecJson) > 2 {
		var parsed LivePanelSpec
		if json.Unmarshal(row.SnapshotSpecJson, &parsed) == nil && len(parsed.Blocks) > 0 {
			snapSpec = &parsed
		}
	}
	var liveSpec *LivePanelSpec
	if len(row.LivePanelSpecJson) > 2 {
		var parsed LivePanelSpec
		if json.Unmarshal(row.LivePanelSpecJson, &parsed) == nil && len(parsed.Blocks) > 0 {
			liveSpec = &parsed
		}
	}
	var liveRefreshed *time.Time
	if row.LiveLastRefreshedAt.Valid {
		ts := row.LiveLastRefreshedAt.Time
		liveRefreshed = &ts
	}
	return SharedPanelRecord{
		Share: PanelShare{
			ID:                   row.ID,
			TenantID:             row.TenantID,
			WidgetID:             row.WidgetID,
			OwnerActorID:         row.OwnerActorID,
			Title:                row.Title,
			Description:          row.Description,
			SnapshotSpec:         snapSpec,
			SnapshotHTML:         row.SnapshotHtml,
			CompanionSlug:        row.CompanionSlug,
			CompanionPublicURL:   row.CompanionPublicUrl,
			AllowTeamLiveRefresh: row.AllowTeamLiveRefresh,
			CreatedAt:            row.CreatedAt.Time,
			UpdatedAt:            row.UpdatedAt.Time,
		},
		LiveTitle:         row.LiveTitle,
		LiveTemplateKind:  fallbackStr(row.LiveTemplateKind, TemplateKindCustom),
		LiveSpec:          liveSpec,
		LiveHTML:          row.LiveHtmlFragment,
		LiveLastRefreshed: liveRefreshed,
		LiveUpdatedAt:     row.LiveUpdatedAt.Time,
	}, nil
}

func shareFromRow(row store.LivePanelShare) PanelShare {
	var spec *LivePanelSpec
	if len(row.SnapshotSpecJson) > 2 {
		var parsed LivePanelSpec
		if json.Unmarshal(row.SnapshotSpecJson, &parsed) == nil && len(parsed.Blocks) > 0 {
			spec = &parsed
		}
	}
	return PanelShare{
		ID:                   row.ID,
		TenantID:             row.TenantID,
		WidgetID:             row.WidgetID,
		OwnerActorID:         row.OwnerActorID,
		Title:                row.Title,
		Description:          row.Description,
		SnapshotSpec:         spec,
		SnapshotHTML:         row.SnapshotHtml,
		CompanionSlug:        row.CompanionSlug,
		CompanionPublicURL:   row.CompanionPublicUrl,
		AllowTeamLiveRefresh: row.AllowTeamLiveRefresh,
		CreatedAt:            row.CreatedAt.Time,
		UpdatedAt:            row.UpdatedAt.Time,
	}
}
