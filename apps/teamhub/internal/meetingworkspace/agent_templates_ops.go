package meetingworkspace

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TemplateStateVersion computes the deterministic optimistic-concurrency state
// version token (`mtpl1:<id>:<16-hex>`) for a built-in or custom template.
func TemplateStateVersion(tpl Template) string {
	var updatedNano int64
	if tpl.UpdatedAt != nil {
		updatedNano = tpl.UpdatedAt.UTC().UnixNano()
	}
	vars := normalizeStringSlice(tpl.AllowedVariables)
	slices.Sort(vars)
	sections := tpl.Sections
	if sections == nil {
		sections = []TemplateSection{}
	}
	payload, _ := json.Marshal(struct {
		ID                 string            `json:"id"`
		Slug               string            `json:"slug"`
		IsBuiltin          bool              `json:"b"`
		IsFavorite         bool              `json:"f"`
		Name               LocalizedText     `json:"n"`
		Description        LocalizedText     `json:"d"`
		Sections           []TemplateSection `json:"s"`
		PromptInstructions string            `json:"p"`
		AllowedVariables   []string          `json:"v"`
		DefaultLengthMode  LengthMode        `json:"l"`
		UpdatedNano        int64             `json:"u"`
	}{
		ID:                 tpl.ID,
		Slug:               tpl.Slug,
		IsBuiltin:          tpl.IsBuiltin,
		IsFavorite:         tpl.IsFavorite,
		Name:               tpl.Name,
		Description:        tpl.Description,
		Sections:           sections,
		PromptInstructions: tpl.PromptInstructions,
		AllowedVariables:   vars,
		DefaultLengthMode:  tpl.DefaultLengthMode,
		UpdatedNano:        updatedNano,
	})
	sum := sha256.Sum256(payload)
	return "mtpl1:" + tpl.ID + ":" + hex.EncodeToString(sum[:8])
}

// ValidTemplateStateVersion reports whether token matches the syntax and
// template ID scope of TemplateStateVersion.
func ValidTemplateStateVersion(templateID, token string) bool {
	if !ValidTemplateID(templateID) {
		return false
	}
	canonicalID := templateID
	if builtin, ok := LookupBuiltinTemplate(templateID); ok {
		canonicalID = builtin.ID
	}
	prefix := "mtpl1:" + canonicalID + ":"
	if !strings.HasPrefix(token, prefix) {
		return false
	}
	return isLowerHex(strings.TrimPrefix(token, prefix), 16)
}

// TemplateSlugStateVersion computes the deterministic slug state version token
// (`mtplslug1:<slug>:<absent|16-hex>`) used for create --dry-run and CAS.
func TemplateSlugStateVersion(slug string, existing *Template) string {
	normalized := strings.ToLower(strings.TrimSpace(slug))
	prefix := "mtplslug1:" + normalized + ":"
	if existing == nil {
		return prefix + "absent"
	}
	sum := sha256.Sum256([]byte(TemplateStateVersion(*existing)))
	return prefix + hex.EncodeToString(sum[:8])
}

// ValidTemplateSlugStateVersion reports whether token matches the syntax and
// slug binding scope of TemplateSlugStateVersion.
func ValidTemplateSlugStateVersion(slug, token string) bool {
	normalized := strings.ToLower(strings.TrimSpace(slug))
	if !ValidTemplateSlug(normalized) {
		return false
	}
	prefix := "mtplslug1:" + normalized + ":"
	if !strings.HasPrefix(token, prefix) {
		return false
	}
	suffix := strings.TrimPrefix(token, prefix)
	return suffix == "absent" || isLowerHex(suffix, 16)
}

// TemplateListStateVersion computes a deterministic digest across all visible
// templates and recurring series defaults (`mtpls1:<16-hex>`).
func TemplateListStateVersion(templates []Template, defaults []SeriesTemplateDefault) string {
	tplVersions := make([]string, 0, len(templates))
	for _, tpl := range templates {
		tplVersions = append(tplVersions, TemplateStateVersion(tpl))
	}
	slices.Sort(tplVersions)
	seriesVersions := make([]string, 0, len(defaults))
	for i := range defaults {
		d := defaults[i]
		seriesVersions = append(seriesVersions, SeriesDefaultStateVersion(d.CalendarSeriesID, &d))
	}
	slices.Sort(seriesVersions)
	payload, _ := json.Marshal(struct {
		Templates []string `json:"t"`
		Series    []string `json:"s"`
	}{
		Templates: tplVersions,
		Series:    seriesVersions,
	})
	sum := sha256.Sum256(payload)
	return "mtpls1:" + hex.EncodeToString(sum[:8])
}

// TemplateInspection summarizes one template and its cascading workspace
// references for dry-run previews and Tier C delete confirmation cards.
type TemplateInspection struct {
	Template               Template
	StateVersion           string
	IsDefaultInPreferences bool
	SeriesDefaultCount     int
}

// ListTemplatesAgent verifies active owner membership and returns all 6
// built-in templates, owner custom templates, and recurring series defaults.
func (s *Service) ListTemplatesAgent(ctx context.Context, tenantID, ownerActorID string) ([]Template, []SeriesTemplateDefault, error) {
	if s.pool != nil {
		if err := verifyActiveHumanOwner(ctx, s.pool, tenantID, ownerActorID); err != nil {
			return nil, nil, err
		}
	}
	return s.ListTemplates(ctx, tenantID, ownerActorID)
}

// ResolveTemplateAgent verifies active owner membership and resolves a
// built-in or owner-scoped custom template without cross-tenant existence leak.
func (s *Service) ResolveTemplateAgent(ctx context.Context, tenantID, ownerActorID, templateID string) (Template, error) {
	templateID = strings.TrimSpace(templateID)
	if !ValidTemplateID(templateID) {
		return Template{}, fmt.Errorf("%w: invalid template_id", ErrInvalidInput)
	}
	if s.pool != nil {
		if err := verifyActiveHumanOwner(ctx, s.pool, tenantID, ownerActorID); err != nil {
			return Template{}, err
		}
	}
	prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return Template{}, err
	}
	return s.resolveTemplateTx(ctx, s.queries, tenantID, ownerActorID, templateID, prefs.FavoriteTemplateIDs)
}

// InspectTemplateAgent verifies active owner membership and loads one
// template together with its cascading references (preferences default and
// recurring series defaults) without mutating DB state.
func (s *Service) InspectTemplateAgent(
	ctx context.Context,
	tenantID, ownerActorID, templateID string,
) (TemplateInspection, error) {
	templateID = strings.TrimSpace(templateID)
	if !ValidTemplateID(templateID) {
		return TemplateInspection{}, fmt.Errorf("%w: invalid template_id", ErrInvalidInput)
	}
	if s.pool != nil {
		if err := verifyActiveHumanOwner(ctx, s.pool, tenantID, ownerActorID); err != nil {
			return TemplateInspection{}, err
		}
	}
	prefs, err := s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
	if err != nil {
		return TemplateInspection{}, err
	}
	tpl, err := s.resolveTemplateTx(ctx, s.queries, tenantID, ownerActorID, templateID, prefs.FavoriteTemplateIDs)
	if err != nil {
		return TemplateInspection{}, err
	}
	seriesRows, err := s.queries.ListMeetingSeriesTemplateDefaults(ctx, store.ListMeetingSeriesTemplateDefaultsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return TemplateInspection{}, fmt.Errorf("inspect template series references: %w", err)
	}
	seriesCount := 0
	for _, row := range seriesRows {
		if row.TemplateID == tpl.ID {
			seriesCount++
		}
	}
	return TemplateInspection{
		Template:               tpl,
		StateVersion:           TemplateStateVersion(tpl),
		IsDefaultInPreferences: prefs.DefaultTemplateID == tpl.ID,
		SeriesDefaultCount:     seriesCount,
	}, nil
}

// InspectTemplateSlugAgent verifies active owner membership and reports
// whether slug is already taken by a built-in or caller-owned custom template.
func (s *Service) InspectTemplateSlugAgent(ctx context.Context, tenantID, ownerActorID, slug string) (*Template, error) {
	normalized := strings.ToLower(strings.TrimSpace(slug))
	if !ValidTemplateSlug(normalized) {
		return nil, fmt.Errorf("%w: invalid template slug", ErrInvalidInput)
	}
	if s.pool != nil {
		if err := verifyActiveHumanOwner(ctx, s.pool, tenantID, ownerActorID); err != nil {
			return nil, err
		}
	}
	if builtin, ok := LookupBuiltinTemplate(normalized); ok {
		return &builtin, nil
	}
	rows, err := s.queries.ListMeetingSummaryTemplates(ctx, store.ListMeetingSummaryTemplatesParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, fmt.Errorf("list templates for slug check: %w", err)
	}
	for _, row := range rows {
		if row.Slug == normalized {
			tpl, err := templateFromRow(row)
			if err != nil {
				return nil, err
			}
			return &tpl, nil
		}
	}
	return nil, nil
}

// CreateTemplateAgentInput carries Agent API inputs for creating one custom
// summary template with CAS and idempotency.
type CreateTemplateAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	Template             CreateTemplateInput
	ExpectedStateVersion string
	OperationID          string
}

type validatedCreateTemplate struct {
	slug               string
	nameEn             string
	nameZhCN           string
	descEn             string
	descZhCN           string
	sections           []TemplateSection
	promptInstructions string
	allowedVariables   []string
	defaultLengthMode  string
	isFavorite         bool
}

func validateCreateTemplateInput(input CreateTemplateInput) (validatedCreateTemplate, error) {
	slug := strings.TrimSpace(strings.ToLower(input.Slug))
	rawNameEn := strings.TrimSpace(input.NameEn)
	rawNameZhCN := strings.TrimSpace(input.NameZhCN)
	rawDescEn := strings.TrimSpace(input.DescriptionEn)
	rawDescZhCN := strings.TrimSpace(input.DescriptionZhCN)
	nameEn := sanitizeSingleLineTemplateText(rawNameEn)
	nameZhCN := sanitizeSingleLineTemplateText(rawNameZhCN)
	descEn := sanitizeSingleLineTemplateText(rawDescEn)
	descZhCN := sanitizeSingleLineTemplateText(rawDescZhCN)
	if !ValidTemplateSlug(slug) || nameEn == "" || utf8.RuneCountInString(rawNameEn) > MaxTemplateNameRunes {
		return validatedCreateTemplate{}, fmt.Errorf("%w: invalid template slug or name_en", ErrInvalidInput)
	}
	if utf8.RuneCountInString(rawNameZhCN) > MaxTemplateNameRunes ||
		utf8.RuneCountInString(rawDescEn) > MaxTemplateDescriptionRunes ||
		utf8.RuneCountInString(rawDescZhCN) > MaxTemplateDescriptionRunes {
		return validatedCreateTemplate{}, fmt.Errorf("%w: template name_zh_cn or description exceeds max length", ErrInvalidInput)
	}
	if IsBuiltinTemplate(slug) {
		return validatedCreateTemplate{}, ErrTemplateSlugConflict
	}
	if len(input.Sections) > MaxTemplateSections || utf8.RuneCountInString(input.PromptInstructions) > MaxTemplatePromptRunes {
		return validatedCreateTemplate{}, fmt.Errorf("%w: template sections or prompt_instructions exceed bounds", ErrInvalidInput)
	}
	sections, err := normalizeAndValidateSections(input.Sections)
	if err != nil {
		return validatedCreateTemplate{}, err
	}
	if err := ValidateTemplateVariables(input.PromptInstructions, input.AllowedVariables); err != nil {
		return validatedCreateTemplate{}, err
	}
	lengthMode := strings.TrimSpace(input.DefaultLengthMode)
	if lengthMode == "" {
		lengthMode = string(LengthModeStandard)
	}
	if !ValidLengthMode(lengthMode) {
		return validatedCreateTemplate{}, fmt.Errorf("%w: invalid default_length_mode", ErrInvalidInput)
	}
	return validatedCreateTemplate{
		slug:               slug,
		nameEn:             nameEn,
		nameZhCN:           nameZhCN,
		descEn:             descEn,
		descZhCN:           descZhCN,
		sections:           sections,
		promptInstructions: strings.TrimSpace(input.PromptInstructions),
		allowedVariables:   normalizeStringSlice(input.AllowedVariables),
		defaultLengthMode:  lengthMode,
		isFavorite:         input.IsFavorite,
	}, nil
}

// ValidateCreateTemplateAgent validates create inputs without touching DB.
func ValidateCreateTemplateAgent(input CreateTemplateInput) error {
	_, err := validateCreateTemplateInput(input)
	return err
}

// CreateTemplateAgent atomically creates a user-owned custom template inside a
// PreferencesLockKey-serialized transaction with active owner check, optional
// idempotency replay/save, and optional expected_state_version slug check.
func (s *Service) CreateTemplateAgent(ctx context.Context, input CreateTemplateAgentInput) (Template, error) {
	if !s.canBeginTx() || strings.TrimSpace(input.OwnerAccountID) == "" ||
		strings.TrimSpace(input.TenantID) == "" || strings.TrimSpace(input.OwnerActorID) == "" {
		return Template{}, fmt.Errorf("%w: invalid create template input", ErrInvalidInput)
	}
	validated, err := validateCreateTemplateInput(input.Template)
	if err != nil {
		return Template{}, err
	}
	if input.ExpectedStateVersion != "" && !ValidTemplateSlugStateVersion(validated.slug, input.ExpectedStateVersion) {
		return Template{}, fmt.Errorf("%w: invalid expected_state_version for template slug", ErrInvalidInput)
	}

	var created Template
	err = s.runTx(ctx, func(tx pgx.Tx) error {
		var (
			idemKey idempotency.Key
			reqHash []byte
		)
		if input.OperationID != "" {
			idemKey = idempotency.AccountKey(input.OwnerAccountID, MeetingWorkspaceAgentIdempotencyOperation(input.TenantID), input.OperationID)
			reqHash = idempotency.HashRequest(struct {
				Action               string              `json:"action"`
				TenantID             string              `json:"tenant_id"`
				OwnerActorID         string              `json:"owner_actor_id"`
				Template             CreateTemplateInput `json:"template"`
				ExpectedStateVersion string              `json:"expected_state_version,omitempty"`
			}{
				Action:               "template_create",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				Template:             input.Template,
				ExpectedStateVersion: input.ExpectedStateVersion,
			})
			if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
				return err
			}
			if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			} else if err != nil {
				return err
			} else if found {
				if err := json.Unmarshal(replay.Body, &created); err != nil {
					return fmt.Errorf("decode create template replay: %w", err)
				}
				return nil
			}
		}

		if err := verifyActiveHumanOwner(ctx, tx, input.TenantID, input.OwnerActorID); err != nil {
			return err
		}
		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, PreferencesLockKey(input.TenantID, input.OwnerActorID)); err != nil {
			return err
		}
		if IsBuiltinTemplate(validated.slug) {
			return ErrTemplateSlugConflict
		}

		if input.ExpectedStateVersion != "" {
			rows, err := q.ListMeetingSummaryTemplates(ctx, store.ListMeetingSummaryTemplatesParams{
				TenantID:     input.TenantID,
				OwnerActorID: input.OwnerActorID,
			})
			if err != nil {
				return fmt.Errorf("list templates for create cas: %w", err)
			}
			var existing *Template
			for _, row := range rows {
				if row.Slug == validated.slug {
					t, decErr := templateFromRow(row)
					if decErr != nil {
						return decErr
					}
					existing = &t
					break
				}
			}
			liveVersion := TemplateSlugStateVersion(validated.slug, existing)
			if subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveVersion)) != 1 {
				return &VersionConflictError{CurrentStateVersion: liveVersion}
			}
		}

		sectionsJSON, err := json.Marshal(validated.sections)
		if err != nil {
			return err
		}
		varsJSON, err := json.Marshal(validated.allowedVariables)
		if err != nil {
			return err
		}
		row, err := q.CreateMeetingSummaryTemplate(ctx, store.CreateMeetingSummaryTemplateParams{
			ID:                 idgen.New("mstpl"),
			TenantID:           input.TenantID,
			OwnerActorID:       input.OwnerActorID,
			Slug:               validated.slug,
			NameEn:             validated.nameEn,
			NameZhCn:           validated.nameZhCN,
			DescriptionEn:      validated.descEn,
			DescriptionZhCn:    validated.descZhCN,
			Sections:           sectionsJSON,
			PromptInstructions: validated.promptInstructions,
			AllowedVariables:   varsJSON,
			DefaultLengthMode:  validated.defaultLengthMode,
			IsFavorite:         validated.isFavorite,
		})
		if err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				return ErrTemplateSlugConflict
			}
			return fmt.Errorf("create custom summary template: %w", err)
		}
		created, err = templateFromRow(row)
		if err != nil {
			return err
		}

		if input.OperationID != "" {
			body, err := json.Marshal(created)
			if err != nil {
				return fmt.Errorf("encode create template replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: created.ID,
				Status:     http.StatusCreated,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Template{}, err
	}
	return created, nil
}

// UpdateTemplateAgentInput carries Agent API inputs for updating a custom
// summary template with CAS and idempotency.
type UpdateTemplateAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	TemplateID           string
	Patch                UpdateTemplateInput
	ExpectedStateVersion string
	OperationID          string
}

// ApplyTemplatePatchPure applies patch to existing and validates all length
// bounds and template variable allowlists without touching DB (used by both
// dry-run preview and UpdateTemplateAgent).
func ApplyTemplatePatchPure(existing Template, input UpdateTemplateInput) (Template, error) {
	next := existing
	if input.NameEn != nil {
		raw := strings.TrimSpace(*input.NameEn)
		v := sanitizeSingleLineTemplateText(raw)
		if v == "" || utf8.RuneCountInString(raw) > MaxTemplateNameRunes {
			return Template{}, fmt.Errorf("%w: invalid name_en", ErrInvalidInput)
		}
		next.Name.En = v
	}
	if input.NameZhCN != nil {
		raw := strings.TrimSpace(*input.NameZhCN)
		if utf8.RuneCountInString(raw) > MaxTemplateNameRunes {
			return Template{}, fmt.Errorf("%w: name_zh_cn exceeds max length", ErrInvalidInput)
		}
		next.Name.ZhCN = sanitizeSingleLineTemplateText(raw)
	}
	if input.DescriptionEn != nil {
		raw := strings.TrimSpace(*input.DescriptionEn)
		if utf8.RuneCountInString(raw) > MaxTemplateDescriptionRunes {
			return Template{}, fmt.Errorf("%w: description_en exceeds max length", ErrInvalidInput)
		}
		next.Description.En = sanitizeSingleLineTemplateText(raw)
	}
	if input.DescriptionZhCN != nil {
		raw := strings.TrimSpace(*input.DescriptionZhCN)
		if utf8.RuneCountInString(raw) > MaxTemplateDescriptionRunes {
			return Template{}, fmt.Errorf("%w: description_zh_cn exceeds max length", ErrInvalidInput)
		}
		next.Description.ZhCN = sanitizeSingleLineTemplateText(raw)
	}
	if input.Sections != nil {
		if len(*input.Sections) > MaxTemplateSections {
			return Template{}, fmt.Errorf("%w: too many sections", ErrInvalidInput)
		}
		secs, err := normalizeAndValidateSections(*input.Sections)
		if err != nil {
			return Template{}, err
		}
		next.Sections = secs
	}
	if input.PromptInstructions != nil {
		if utf8.RuneCountInString(*input.PromptInstructions) > MaxTemplatePromptRunes {
			return Template{}, fmt.Errorf("%w: prompt_instructions too long", ErrInvalidInput)
		}
		next.PromptInstructions = strings.TrimSpace(*input.PromptInstructions)
	}
	if input.AllowedVariables != nil {
		next.AllowedVariables = normalizeStringSlice(*input.AllowedVariables)
	}
	if err := ValidateTemplateVariables(next.PromptInstructions, next.AllowedVariables); err != nil {
		return Template{}, err
	}
	if input.DefaultLengthMode != nil {
		m := strings.TrimSpace(*input.DefaultLengthMode)
		if !ValidLengthMode(m) {
			return Template{}, fmt.Errorf("%w: invalid default_length_mode", ErrInvalidInput)
		}
		next.DefaultLengthMode = LengthMode(m)
	}
	if input.IsFavorite != nil {
		next.IsFavorite = *input.IsFavorite
	}
	return next, nil
}

func templatesEqualForWrite(a, b Template) bool {
	return a.IsFavorite == b.IsFavorite &&
		a.Name == b.Name &&
		a.Description == b.Description &&
		slices.Equal(a.Sections, b.Sections) &&
		a.PromptInstructions == b.PromptInstructions &&
		slices.Equal(normalizeStringSlice(a.AllowedVariables), normalizeStringSlice(b.AllowedVariables)) &&
		a.DefaultLengthMode == b.DefaultLengthMode
}

// UpdateTemplateAgent atomically updates an owner-scoped custom template
// inside a PreferencesLockKey-serialized transaction with active owner check,
// built-in immutability guard, idempotency replay/save, and CAS verification.
func (s *Service) UpdateTemplateAgent(ctx context.Context, input UpdateTemplateAgentInput) (Template, error) {
	templateID := strings.TrimSpace(input.TemplateID)
	if !s.canBeginTx() || strings.TrimSpace(input.OwnerAccountID) == "" || !ValidTemplateID(templateID) {
		return Template{}, fmt.Errorf("%w: invalid template_id", ErrInvalidInput)
	}
	if input.ExpectedStateVersion != "" && !ValidTemplateStateVersion(templateID, input.ExpectedStateVersion) {
		return Template{}, fmt.Errorf("%w: invalid expected_state_version for template", ErrInvalidInput)
	}

	var saved Template
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		var (
			idemKey idempotency.Key
			reqHash []byte
		)
		if input.OperationID != "" {
			idemKey = idempotency.AccountKey(input.OwnerAccountID, MeetingWorkspaceAgentIdempotencyOperation(input.TenantID), input.OperationID)
			reqHash = idempotency.HashRequest(struct {
				Action               string              `json:"action"`
				TenantID             string              `json:"tenant_id"`
				OwnerActorID         string              `json:"owner_actor_id"`
				TemplateID           string              `json:"template_id"`
				Patch                UpdateTemplateInput `json:"patch"`
				ExpectedStateVersion string              `json:"expected_state_version,omitempty"`
			}{
				Action:               "template_update",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				TemplateID:           templateID,
				Patch:                input.Patch,
				ExpectedStateVersion: input.ExpectedStateVersion,
			})
			if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
				return err
			}
			if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			} else if err != nil {
				return err
			} else if found {
				if err := json.Unmarshal(replay.Body, &saved); err != nil {
					return fmt.Errorf("decode update template replay: %w", err)
				}
				return nil
			}
		}

		if err := verifyActiveHumanOwner(ctx, tx, input.TenantID, input.OwnerActorID); err != nil {
			return err
		}
		if IsBuiltinTemplate(templateID) {
			return ErrBuiltinTemplateImmutable
		}
		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, PreferencesLockKey(input.TenantID, input.OwnerActorID)); err != nil {
			return err
		}
		existingRow, err := q.GetMeetingSummaryTemplate(ctx, store.GetMeetingSummaryTemplateParams{
			TenantID:     input.TenantID,
			OwnerActorID: input.OwnerActorID,
			ID:           templateID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("read custom template: %w", err)
		}
		existing, err := templateFromRow(existingRow)
		if err != nil {
			return err
		}
		liveVersion := TemplateStateVersion(existing)
		if input.ExpectedStateVersion != "" &&
			subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveVersion)) != 1 {
			return &VersionConflictError{CurrentStateVersion: liveVersion}
		}

		next, err := ApplyTemplatePatchPure(existing, input.Patch)
		if err != nil {
			return err
		}
		if templatesEqualForWrite(existing, next) {
			saved = existing
		} else {
			sectionsJSON, err := json.Marshal(next.Sections)
			if err != nil {
				return err
			}
			varsJSON, err := json.Marshal(next.AllowedVariables)
			if err != nil {
				return err
			}
			updatedRow, err := q.UpdateMeetingSummaryTemplate(ctx, store.UpdateMeetingSummaryTemplateParams{
				TenantID:           input.TenantID,
				OwnerActorID:       input.OwnerActorID,
				ID:                 templateID,
				NameEn:             next.Name.En,
				NameZhCn:           next.Name.ZhCN,
				DescriptionEn:      next.Description.En,
				DescriptionZhCn:    next.Description.ZhCN,
				Sections:           sectionsJSON,
				PromptInstructions: next.PromptInstructions,
				AllowedVariables:   varsJSON,
				DefaultLengthMode:  string(next.DefaultLengthMode),
				IsFavorite:         next.IsFavorite,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return fmt.Errorf("update custom template: %w", err)
			}
			saved, err = templateFromRow(updatedRow)
			if err != nil {
				return err
			}
		}

		if input.OperationID != "" {
			body, err := json.Marshal(saved)
			if err != nil {
				return fmt.Errorf("encode update template replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: saved.ID,
				Status:     http.StatusOK,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Template{}, err
	}
	return saved, nil
}

// SetTemplateFavoriteAgentInput carries Agent API inputs for pinning or
// unpinning a built-in or owner-scoped custom template.
type SetTemplateFavoriteAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	TemplateID           string
	IsFavorite           bool
	ExpectedStateVersion string
	OperationID          string
}

// SetTemplateFavoriteAgent atomically pins or unpins a built-in or custom
// template inside a PreferencesLockKey-serialized transaction with active
// owner check, optional idempotency replay/save, and CAS verification.
func (s *Service) SetTemplateFavoriteAgent(ctx context.Context, input SetTemplateFavoriteAgentInput) (Template, error) {
	templateID := strings.TrimSpace(input.TemplateID)
	if !s.canBeginTx() || strings.TrimSpace(input.OwnerAccountID) == "" || !ValidTemplateID(templateID) {
		return Template{}, fmt.Errorf("%w: invalid template_id", ErrInvalidInput)
	}
	if input.ExpectedStateVersion != "" && !ValidTemplateStateVersion(templateID, input.ExpectedStateVersion) {
		return Template{}, fmt.Errorf("%w: invalid expected_state_version for template", ErrInvalidInput)
	}

	var saved Template
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		var (
			idemKey idempotency.Key
			reqHash []byte
		)
		if input.OperationID != "" {
			idemKey = idempotency.AccountKey(input.OwnerAccountID, MeetingWorkspaceAgentIdempotencyOperation(input.TenantID), input.OperationID)
			reqHash = idempotency.HashRequest(struct {
				Action               string `json:"action"`
				TenantID             string `json:"tenant_id"`
				OwnerActorID         string `json:"owner_actor_id"`
				TemplateID           string `json:"template_id"`
				IsFavorite           bool   `json:"is_favorite"`
				ExpectedStateVersion string `json:"expected_state_version,omitempty"`
			}{
				Action:               "template_favorite",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				TemplateID:           templateID,
				IsFavorite:           input.IsFavorite,
				ExpectedStateVersion: input.ExpectedStateVersion,
			})
			if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
				return err
			}
			if replay, found, err := idempotency.Lookup(ctx, tx, idemKey, reqHash); errors.Is(err, idempotency.ErrConflict) {
				return ErrIdempotencyConflict
			} else if err != nil {
				return err
			} else if found {
				if err := json.Unmarshal(replay.Body, &saved); err != nil {
					return fmt.Errorf("decode template favorite replay: %w", err)
				}
				return nil
			}
		}

		if err := verifyActiveHumanOwner(ctx, tx, input.TenantID, input.OwnerActorID); err != nil {
			return err
		}
		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, PreferencesLockKey(input.TenantID, input.OwnerActorID)); err != nil {
			return err
		}

		if builtin, ok := LookupBuiltinTemplate(templateID); ok {
			prefs, err := s.readPreferencesTx(ctx, q, input.TenantID, input.OwnerActorID)
			if err != nil {
				return err
			}
			builtin.IsFavorite = slices.Contains(prefs.FavoriteTemplateIDs, builtin.ID)
			liveVersion := TemplateStateVersion(builtin)
			if input.ExpectedStateVersion != "" &&
				subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveVersion)) != 1 {
				return &VersionConflictError{CurrentStateVersion: liveVersion}
			}
			if builtin.IsFavorite != input.IsFavorite {
				var nextFavs []string
				for _, id := range prefs.FavoriteTemplateIDs {
					if id != builtin.ID {
						nextFavs = append(nextFavs, id)
					}
				}
				if input.IsFavorite {
					nextFavs = append(nextFavs, builtin.ID)
				}
				prefs.FavoriteTemplateIDs = nextFavs
				if _, err := s.savePreferencesTx(ctx, q, input.TenantID, input.OwnerActorID, prefs); err != nil {
					return err
				}
				builtin.IsFavorite = input.IsFavorite
			}
			saved = builtin
		} else {
			existingRow, err := q.GetMeetingSummaryTemplate(ctx, store.GetMeetingSummaryTemplateParams{
				TenantID:     input.TenantID,
				OwnerActorID: input.OwnerActorID,
				ID:           templateID,
			})
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return fmt.Errorf("read custom template for favorite: %w", err)
			}
			existing, err := templateFromRow(existingRow)
			if err != nil {
				return err
			}
			liveVersion := TemplateStateVersion(existing)
			if input.ExpectedStateVersion != "" &&
				subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveVersion)) != 1 {
				return &VersionConflictError{CurrentStateVersion: liveVersion}
			}
			if existing.IsFavorite == input.IsFavorite {
				saved = existing
			} else {
				sectionsJSON, err := json.Marshal(existing.Sections)
				if err != nil {
					return err
				}
				varsJSON, err := json.Marshal(existing.AllowedVariables)
				if err != nil {
					return err
				}
				updatedRow, err := q.UpdateMeetingSummaryTemplate(ctx, store.UpdateMeetingSummaryTemplateParams{
					TenantID:           input.TenantID,
					OwnerActorID:       input.OwnerActorID,
					ID:                 existing.ID,
					NameEn:             existing.Name.En,
					NameZhCn:           existing.Name.ZhCN,
					DescriptionEn:      existing.Description.En,
					DescriptionZhCn:    existing.Description.ZhCN,
					Sections:           sectionsJSON,
					PromptInstructions: existing.PromptInstructions,
					AllowedVariables:   varsJSON,
					DefaultLengthMode:  string(existing.DefaultLengthMode),
					IsFavorite:         input.IsFavorite,
				})
				if errors.Is(err, pgx.ErrNoRows) {
					return ErrNotFound
				}
				if err != nil {
					return fmt.Errorf("update custom template favorite: %w", err)
				}
				saved, err = templateFromRow(updatedRow)
				if err != nil {
					return err
				}
			}
		}

		if input.OperationID != "" {
			body, err := json.Marshal(saved)
			if err != nil {
				return fmt.Errorf("encode template favorite replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: saved.ID,
				Status:     http.StatusOK,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return Template{}, err
	}
	return saved, nil
}

// DeleteTemplateAgent atomically verifies active owner membership, built-in
// immutability, and expectedStateVersion inside a PreferencesLockKey-guarded
// transaction, then deletes the custom template and cleans up preferences,
// recurring series defaults, and per-meeting summary configs.
func (s *Service) DeleteTemplateAgent(
	ctx context.Context,
	tenantID, ownerActorID, templateID, expectedStateVersion string,
) error {
	templateID = strings.TrimSpace(templateID)
	if !s.canBeginTx() || !ValidTemplateID(templateID) || !ValidTemplateStateVersion(templateID, expectedStateVersion) {
		return fmt.Errorf("%w: invalid template delete parameters", ErrInvalidInput)
	}
	if IsBuiltinTemplate(templateID) {
		return ErrBuiltinTemplateImmutable
	}
	return s.runTx(ctx, func(tx pgx.Tx) error {
		if err := verifyActiveHumanOwner(ctx, tx, tenantID, ownerActorID); err != nil {
			return err
		}
		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, PreferencesLockKey(tenantID, ownerActorID)); err != nil {
			return err
		}
		existingRow, err := q.GetMeetingSummaryTemplate(ctx, store.GetMeetingSummaryTemplateParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			ID:           templateID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("read custom template for delete: %w", err)
		}
		existing, err := templateFromRow(existingRow)
		if err != nil {
			return err
		}
		liveVersion := TemplateStateVersion(existing)
		if subtle.ConstantTimeCompare([]byte(liveVersion), []byte(expectedStateVersion)) != 1 {
			return &VersionConflictError{CurrentStateVersion: liveVersion}
		}
		if _, err := q.DeleteMeetingSummaryTemplate(ctx, store.DeleteMeetingSummaryTemplateParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			ID:           templateID,
		}); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return fmt.Errorf("delete custom template: %w", err)
		}
		if err := q.ResetDeletedTemplateFromPreferences(ctx, store.ResetDeletedTemplateFromPreferencesParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			TemplateID:   templateID,
		}); err != nil {
			return fmt.Errorf("clean template from preferences: %w", err)
		}
		if err := q.DeleteSeriesDefaultsForTemplate(ctx, store.DeleteSeriesDefaultsForTemplateParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			TemplateID:   templateID,
		}); err != nil {
			return fmt.Errorf("clean template from series defaults: %w", err)
		}
		if err := q.ResetSummaryConfigsForTemplate(ctx, store.ResetSummaryConfigsForTemplateParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
			TemplateID:   templateID,
		}); err != nil {
			return fmt.Errorf("clean template from summary configs: %w", err)
		}
		return nil
	})
}
