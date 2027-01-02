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
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var (
	// ErrOwnerUnavailable reports that the bound Human owner actor does not
	// exist or holds a suspended/offboarded enterprise membership.
	ErrOwnerUnavailable = errors.New("meeting workspace owner is unavailable or suspended")

	templateIDPattern       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)
	calendarSeriesIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:@+=-]{0,255}$`)
)

// VersionConflictError wraps ErrVersionConflict with the current live state
// version token so Agent API handlers can include current_state_version in
// HTTP 409 error details.
type VersionConflictError struct {
	CurrentStateVersion string
}

func (e *VersionConflictError) Error() string {
	return ErrVersionConflict.Error()
}

func (e *VersionConflictError) Unwrap() error {
	return ErrVersionConflict
}

// ValidTemplateID reports whether id matches the canonical template identifier
// syntax (built-in slugs or custom mstpl_* IDs) without traversal characters.
func ValidTemplateID(id string) bool {
	return templateIDPattern.MatchString(id)
}

// ValidTemplateSlug reports whether slug matches the canonical custom template
// slug pattern (`^[a-z0-9][a-z0-9_-]{0,63}$`).
func ValidTemplateSlug(slug string) bool {
	return templateSlugPattern.MatchString(slug)
}

// ValidCalendarSeriesID reports whether seriesID is a safe, bounded recurring
// calendar series identifier free of path traversal, whitespace, or controls.
func ValidCalendarSeriesID(seriesID string) bool {
	if seriesID == "" || len(seriesID) > MaxCalendarSeriesIDRunes || strings.Contains(seriesID, "..") {
		return false
	}
	return calendarSeriesIDPattern.MatchString(seriesID)
}

func isLowerHex(s string, exactLen int) bool {
	if len(s) != exactLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// PreferencesStateVersion computes the deterministic optimistic-concurrency
// state version token (`mpref1:<16-hex>`) for owner workspace preferences.
func PreferencesStateVersion(prefs WorkspacePreferences) string {
	var updatedNano int64
	if prefs.UpdatedAt != nil {
		updatedNano = prefs.UpdatedAt.UTC().UnixNano()
	}
	vars := normalizeStringSlice(prefs.AutoFormatVariables)
	favs := normalizeStringSlice(prefs.FavoriteTemplateIDs)
	slices.Sort(vars)
	slices.Sort(favs)
	var selfDisplay, selfSpeaker, selfWiki string
	if prefs.SelfSpeakerProfile != nil {
		selfDisplay = prefs.SelfSpeakerProfile.DisplayName
		selfSpeaker = prefs.SelfSpeakerProfile.DefaultSpeakerID
		selfWiki = prefs.SelfSpeakerProfile.WikiContactID
	}
	payload, _ := json.Marshal(struct {
		UpdatedNano int64    `json:"u"`
		AutoSum     bool     `json:"a"`
		AutoPrep    bool     `json:"ap"`
		DefaultTpl  string   `json:"t"`
		DefaultLen  string   `json:"l"`
		AutoInstr   string   `json:"i"`
		AutoVars    []string `json:"v"`
		Favorites   []string `json:"f"`
		SelfDisplay string   `json:"sd"`
		SelfSpeaker string   `json:"ss"`
		SelfWiki    string   `json:"sw"`
	}{
		UpdatedNano: updatedNano,
		AutoSum:     prefs.AutoSummarizeMeetings,
		AutoPrep:    prefs.AutoPrepareMeetingBriefs,
		DefaultTpl:  prefs.DefaultTemplateID,
		DefaultLen:  string(prefs.DefaultLengthMode),
		AutoInstr:   prefs.AutoFormatInstructions,
		AutoVars:    vars,
		Favorites:   favs,
		SelfDisplay: selfDisplay,
		SelfSpeaker: selfSpeaker,
		SelfWiki:    selfWiki,
	})
	sum := sha256.Sum256(payload)
	return "mpref1:" + hex.EncodeToString(sum[:8])
}

// ValidPreferencesStateVersion reports whether token matches `mpref1:<16-hex>`.
func ValidPreferencesStateVersion(token string) bool {
	if !strings.HasPrefix(token, "mpref1:") {
		return false
	}
	return isLowerHex(strings.TrimPrefix(token, "mpref1:"), 16)
}

func seriesIDHash12(seriesID string) string {
	sum := sha256.Sum256([]byte("series:" + seriesID))
	return hex.EncodeToString(sum[:6])
}

// SeriesDefaultStateVersion computes the deterministic optimistic-concurrency
// state version token (`mser1:<seriesHash12>:<absent|16-hex>`) for one
// recurring calendar series default.
func SeriesDefaultStateVersion(seriesID string, def *SeriesTemplateDefault) string {
	prefix := "mser1:" + seriesIDHash12(seriesID) + ":"
	if def == nil {
		return prefix + "absent"
	}
	payload := fmt.Sprintf(
		"%s\x00%s\x00%s\x00%s\x00%d",
		def.CalendarSeriesID,
		def.TemplateID,
		string(def.LengthMode),
		def.DefaultFolderID,
		def.UpdatedAt.UTC().UnixNano(),
	)
	sum := sha256.Sum256([]byte(payload))
	return prefix + hex.EncodeToString(sum[:8])
}

// ValidSeriesDefaultStateVersion reports whether token matches the syntax and
// series binding scope of SeriesDefaultStateVersion(seriesID, ...).
func ValidSeriesDefaultStateVersion(seriesID, token string) bool {
	if !ValidCalendarSeriesID(seriesID) {
		return false
	}
	prefix := "mser1:" + seriesIDHash12(seriesID) + ":"
	if !strings.HasPrefix(token, prefix) {
		return false
	}
	suffix := strings.TrimPrefix(token, prefix)
	return suffix == "absent" || isLowerHex(suffix, 16)
}

type activeHumanOwnerQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

const activeHumanOwnerSQL = `SELECT 1
FROM public.actors owner_actor
WHERE owner_actor.id = $1
  AND owner_actor.tenant_id = $2
  AND owner_actor.kind = 'human'
  AND NOT EXISTS (
      SELECT 1
      FROM public.enterprise_memberships em
      WHERE em.tenant_id = owner_actor.tenant_id
        AND em.actor_id = owner_actor.id
        AND em.status NOT IN ('active', 'invited')
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.enterprise_memberships em
      WHERE em.tenant_id = owner_actor.tenant_id
        AND owner_actor.account_id IS NOT NULL
        AND em.account_id = owner_actor.account_id
        AND em.status NOT IN ('active', 'invited')
  )`

func verifyActiveHumanOwner(ctx context.Context, q activeHumanOwnerQuerier, tenantID, ownerActorID string) error {
	if q == nil {
		return nil
	}
	var one int
	err := q.QueryRow(ctx, activeHumanOwnerSQL, ownerActorID, tenantID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrOwnerUnavailable
	}
	if err != nil {
		return fmt.Errorf("verify active meeting workspace owner: %w", err)
	}
	return nil
}

// GetPreferencesAgent verifies active owner membership and reads the bound
// Human owner's Meeting Workspace preferences.
func (s *Service) GetPreferencesAgent(ctx context.Context, tenantID, ownerActorID string) (WorkspacePreferences, error) {
	if s.pool != nil {
		if err := verifyActiveHumanOwner(ctx, s.pool, tenantID, ownerActorID); err != nil {
			return WorkspacePreferences{}, err
		}
	}
	return s.readPreferencesTx(ctx, s.queries, tenantID, ownerActorID)
}

// UpdatePreferencesAgentInput carries Agent API inputs for updating owner
// Meeting Workspace preferences with CAS and idempotency.
type UpdatePreferencesAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	Update               UpdatePreferencesInput
	ExpectedStateVersion string
	OperationID          string
}

func preferencesEqualForWrite(a, b WorkspacePreferences) bool {
	if a.AutoSummarizeMeetings != b.AutoSummarizeMeetings ||
		a.AutoPrepareMeetingBriefs != b.AutoPrepareMeetingBriefs ||
		a.DefaultTemplateID != b.DefaultTemplateID ||
		a.DefaultLengthMode != b.DefaultLengthMode ||
		a.AutoFormatInstructions != b.AutoFormatInstructions ||
		!slices.Equal(normalizeStringSlice(a.AutoFormatVariables), normalizeStringSlice(b.AutoFormatVariables)) {
		return false
	}
	if (a.SelfSpeakerProfile == nil) != (b.SelfSpeakerProfile == nil) {
		return false
	}
	if a.SelfSpeakerProfile != nil && *a.SelfSpeakerProfile != *b.SelfSpeakerProfile {
		return false
	}
	return true
}

func normalizePreferencesSelfProfile(p *SelfSpeakerProfile) *SelfSpeakerProfile {
	if p == nil {
		return nil
	}
	cp := SelfSpeakerProfile{
		DisplayName:      strings.TrimSpace(p.DisplayName),
		DefaultSpeakerID: strings.TrimSpace(p.DefaultSpeakerID),
		WikiContactID:    strings.TrimSpace(p.WikiContactID),
	}
	if cp.DisplayName == "" && cp.DefaultSpeakerID == "" && cp.WikiContactID == "" {
		return nil
	}
	return &cp
}

// UpdatePreferencesAgent atomically validates and persists Meeting Workspace
// preferences with advisory-lock serialization, active enterprise membership
// verification, optional idempotency replay/save, and expected_state_version
// CAS protection.
func (s *Service) UpdatePreferencesAgent(ctx context.Context, input UpdatePreferencesAgentInput) (WorkspacePreferences, error) {
	if !s.canBeginTx() || strings.TrimSpace(input.OwnerAccountID) == "" ||
		strings.TrimSpace(input.TenantID) == "" || strings.TrimSpace(input.OwnerActorID) == "" {
		return WorkspacePreferences{}, fmt.Errorf("%w: invalid meeting preferences input", ErrInvalidInput)
	}
	if input.ExpectedStateVersion != "" && !ValidPreferencesStateVersion(input.ExpectedStateVersion) {
		return WorkspacePreferences{}, fmt.Errorf("%w: invalid expected_state_version for preferences", ErrInvalidInput)
	}

	var saved WorkspacePreferences
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		var (
			idemKey idempotency.Key
			reqHash []byte
		)
		if input.OperationID != "" {
			idemKey = idempotency.AccountKey(input.OwnerAccountID, MeetingWorkspaceAgentIdempotencyOperation(input.TenantID), input.OperationID)
			reqHash = idempotency.HashRequest(struct {
				Action               string                 `json:"action"`
				TenantID             string                 `json:"tenant_id"`
				OwnerActorID         string                 `json:"owner_actor_id"`
				Update               UpdatePreferencesInput `json:"update"`
				ExpectedStateVersion string                 `json:"expected_state_version,omitempty"`
			}{
				Action:               "preferences_set",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				Update:               input.Update,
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
					return fmt.Errorf("decode meeting preferences replay: %w", err)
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
		current, err := s.readPreferencesTx(ctx, q, input.TenantID, input.OwnerActorID)
		if err != nil {
			return err
		}
		liveVersion := PreferencesStateVersion(current)
		if input.ExpectedStateVersion != "" &&
			subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveVersion)) != 1 {
			return &VersionConflictError{CurrentStateVersion: liveVersion}
		}

		next, err := s.applyPreferencesPatchTx(ctx, q, input.TenantID, input.OwnerActorID, current, input.Update)
		if err != nil {
			return err
		}
		if current.UpdatedAt != nil && preferencesEqualForWrite(current, next) {
			saved = current
		} else {
			saved, err = s.savePreferencesTx(ctx, q, input.TenantID, input.OwnerActorID, next)
			if err != nil {
				return err
			}
		}

		if input.OperationID != "" {
			body, err := json.Marshal(saved)
			if err != nil {
				return fmt.Errorf("encode meeting preferences replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: input.TenantID + ":" + input.OwnerActorID,
				Status:     http.StatusOK,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return WorkspacePreferences{}, err
	}
	return saved, nil
}

func (s *Service) applyPreferencesPatchTx(
	ctx context.Context,
	q *store.Queries,
	tenantID, ownerActorID string,
	current WorkspacePreferences,
	input UpdatePreferencesInput,
) (WorkspacePreferences, error) {
	next := current
	if input.AutoSummarizeMeetings != nil {
		next.AutoSummarizeMeetings = *input.AutoSummarizeMeetings
	}
	if input.AutoPrepareMeetingBriefs != nil {
		next.AutoPrepareMeetingBriefs = *input.AutoPrepareMeetingBriefs
	}
	if input.DefaultTemplateID != nil {
		tplID := strings.TrimSpace(*input.DefaultTemplateID)
		if !ValidTemplateID(tplID) {
			return WorkspacePreferences{}, fmt.Errorf("%w: invalid default_template_id", ErrInvalidInput)
		}
		if err := lockCustomTemplateForShareTx(ctx, q, tenantID, ownerActorID, tplID); err != nil {
			return WorkspacePreferences{}, err
		}
		tpl, err := s.resolveTemplateTx(ctx, q, tenantID, ownerActorID, tplID, current.FavoriteTemplateIDs)
		if errors.Is(err, ErrNotFound) {
			return WorkspacePreferences{}, fmt.Errorf("%w: default_template_id does not reference an accessible summary template", ErrInvalidInput)
		}
		if err != nil {
			return WorkspacePreferences{}, err
		}
		next.DefaultTemplateID = tpl.ID
	}
	if input.DefaultLengthMode != nil {
		mode := strings.TrimSpace(*input.DefaultLengthMode)
		if !ValidLengthMode(mode) {
			return WorkspacePreferences{}, fmt.Errorf("%w: invalid default_length_mode", ErrInvalidInput)
		}
		next.DefaultLengthMode = LengthMode(mode)
	}
	if input.AutoFormatSet {
		if utf8.RuneCountInString(input.AutoFormatInstruction) > MaxAutoFormatInstructionRunes {
			return WorkspacePreferences{}, fmt.Errorf("%w: auto_format_preference.instructions exceeds max length", ErrInvalidInput)
		}
		if err := ValidateTemplateVariables(input.AutoFormatInstruction, input.AutoFormatVariables); err != nil {
			return WorkspacePreferences{}, err
		}
		next.AutoFormatInstructions = strings.TrimSpace(input.AutoFormatInstruction)
		next.AutoFormatVariables = normalizeStringSlice(input.AutoFormatVariables)
	}
	if input.SelfSpeakerProfileSet {
		p := normalizePreferencesSelfProfile(input.SelfSpeakerProfile)
		if p != nil {
			if p.DefaultSpeakerID != "" && !speakerIDPattern.MatchString(p.DefaultSpeakerID) {
				return WorkspacePreferences{}, fmt.Errorf("%w: invalid default_speaker_id", ErrInvalidInput)
			}
			if utf8.RuneCountInString(p.DisplayName) > MaxSpeakerDisplayNameRunes {
				return WorkspacePreferences{}, fmt.Errorf("%w: self speaker display_name exceeds max length", ErrInvalidInput)
			}
			if utf8.RuneCountInString(p.WikiContactID) > MaxWikiContactIDRunes {
				return WorkspacePreferences{}, fmt.Errorf("%w: self speaker wiki_contact_id exceeds max length", ErrInvalidInput)
			}
			if p.WikiContactID != "" {
				if err := s.validateContactReferences(ctx, q, tenantID, ownerActorID, p.WikiContactID, ""); err != nil {
					return WorkspacePreferences{}, err
				}
			}
		}
		next.SelfSpeakerProfile = p
	}
	return next, nil
}

// InspectSeriesDefaultAgent verifies active owner membership and returns the
// current recurring series default (or nil if none is set).
func (s *Service) InspectSeriesDefaultAgent(
	ctx context.Context,
	tenantID, ownerActorID, seriesID string,
) (*SeriesTemplateDefault, error) {
	if !ValidCalendarSeriesID(seriesID) {
		return nil, fmt.Errorf("%w: invalid calendar_series_id", ErrInvalidInput)
	}
	if s.pool != nil {
		if err := verifyActiveHumanOwner(ctx, s.pool, tenantID, ownerActorID); err != nil {
			return nil, err
		}
	}
	row, err := s.queries.GetMeetingSeriesTemplateDefault(ctx, store.GetMeetingSeriesTemplateDefaultParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CalendarSeriesID: seriesID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("inspect series default: %w", err)
	}
	def := SeriesTemplateDefault{
		CalendarSeriesID: row.CalendarSeriesID,
		TemplateID:       row.TemplateID,
		LengthMode:       LengthMode(row.LengthMode),
		DefaultFolderID:  row.DefaultFolderID.String,
		UpdatedAt:        row.UpdatedAt.Time.UTC(),
	}
	return &def, nil
}

// PutSeriesDefaultAgentInput carries Agent API inputs for saving a recurring
// calendar series template default.
type PutSeriesDefaultAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	CalendarSeriesID     string
	TemplateID           string
	LengthMode           string
	ExpectedStateVersion string
	OperationID          string
}

// PutSeriesDefaultAgent atomically sets a recurring calendar series default
// inside a PreferencesLockKey-serialized transaction with active owner check,
// optional idempotency replay/save, and expected_state_version verification.
func (s *Service) PutSeriesDefaultAgent(
	ctx context.Context,
	input PutSeriesDefaultAgentInput,
) (SeriesTemplateDefault, error) {
	seriesID := strings.TrimSpace(input.CalendarSeriesID)
	templateID := strings.TrimSpace(input.TemplateID)
	if !s.canBeginTx() || strings.TrimSpace(input.OwnerAccountID) == "" ||
		!ValidCalendarSeriesID(seriesID) || !ValidTemplateID(templateID) {
		return SeriesTemplateDefault{}, fmt.Errorf("%w: invalid calendar_series_id or template_id", ErrInvalidInput)
	}
	if input.LengthMode != "" && !ValidLengthMode(strings.TrimSpace(input.LengthMode)) {
		return SeriesTemplateDefault{}, fmt.Errorf("%w: invalid length_mode", ErrInvalidInput)
	}
	if input.ExpectedStateVersion != "" && !ValidSeriesDefaultStateVersion(seriesID, input.ExpectedStateVersion) {
		return SeriesTemplateDefault{}, fmt.Errorf("%w: invalid expected_state_version for calendar_series_id", ErrInvalidInput)
	}

	var saved SeriesTemplateDefault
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
				CalendarSeriesID     string `json:"calendar_series_id"`
				TemplateID           string `json:"template_id"`
				LengthMode           string `json:"length_mode,omitempty"`
				ExpectedStateVersion string `json:"expected_state_version,omitempty"`
			}{
				Action:               "series_default_set",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				CalendarSeriesID:     seriesID,
				TemplateID:           templateID,
				LengthMode:           strings.TrimSpace(input.LengthMode),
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
					return fmt.Errorf("decode series default replay: %w", err)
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
		if err := lockCustomTemplateForShareTx(ctx, q, input.TenantID, input.OwnerActorID, templateID); err != nil {
			return err
		}
		prefs, err := s.readPreferencesTx(ctx, q, input.TenantID, input.OwnerActorID)
		if err != nil {
			return err
		}
		tpl, err := s.resolveTemplateTx(ctx, q, input.TenantID, input.OwnerActorID, templateID, prefs.FavoriteTemplateIDs)
		if err != nil {
			return err
		}
		mode := strings.TrimSpace(input.LengthMode)
		if mode == "" {
			mode = string(tpl.DefaultLengthMode)
		}
		if !ValidLengthMode(mode) {
			return fmt.Errorf("%w: invalid length_mode", ErrInvalidInput)
		}

		var existing *SeriesTemplateDefault
		if row, rowErr := q.GetMeetingSeriesTemplateDefault(ctx, store.GetMeetingSeriesTemplateDefaultParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CalendarSeriesID: seriesID,
		}); rowErr == nil {
			d := SeriesTemplateDefault{
				CalendarSeriesID: row.CalendarSeriesID,
				TemplateID:       row.TemplateID,
				LengthMode:       LengthMode(row.LengthMode),
				DefaultFolderID:  row.DefaultFolderID.String,
				UpdatedAt:        row.UpdatedAt.Time.UTC(),
			}
			existing = &d
		} else if !errors.Is(rowErr, pgx.ErrNoRows) {
			return fmt.Errorf("read existing series default: %w", rowErr)
		}

		liveVersion := SeriesDefaultStateVersion(seriesID, existing)
		if input.ExpectedStateVersion != "" &&
			subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveVersion)) != 1 {
			return &VersionConflictError{CurrentStateVersion: liveVersion}
		}

		if existing != nil && existing.TemplateID == tpl.ID && string(existing.LengthMode) == mode {
			saved = *existing
		} else {
			existingFolderID := ""
			if existing != nil {
				existingFolderID = existing.DefaultFolderID
			}
			row, err := q.UpsertMeetingSeriesTemplateDefault(ctx, store.UpsertMeetingSeriesTemplateDefaultParams{
				TenantID:         input.TenantID,
				OwnerActorID:     input.OwnerActorID,
				CalendarSeriesID: seriesID,
				TemplateID:       tpl.ID,
				LengthMode:       mode,
				DefaultFolderID:  optionalText(existingFolderID),
			})
			if err != nil {
				return fmt.Errorf("upsert series default: %w", err)
			}
			saved = SeriesTemplateDefault{
				CalendarSeriesID: row.CalendarSeriesID,
				TemplateID:       row.TemplateID,
				LengthMode:       LengthMode(row.LengthMode),
				DefaultFolderID:  row.DefaultFolderID.String,
				UpdatedAt:        row.UpdatedAt.Time.UTC(),
			}
		}

		if input.OperationID != "" {
			body, err := json.Marshal(saved)
			if err != nil {
				return fmt.Errorf("encode series default replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: seriesID,
				Status:     http.StatusOK,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return SeriesTemplateDefault{}, err
	}
	return saved, nil
}

// DeleteSeriesDefaultAgentInput carries Agent API inputs for removing one
// recurring calendar series default override.
type DeleteSeriesDefaultAgentInput struct {
	OwnerAccountID       string
	TenantID             string
	OwnerActorID         string
	CalendarSeriesID     string
	ExpectedStateVersion string
	OperationID          string
}

// DeleteSeriesDefaultAgent removes one recurring series default inside a
// PreferencesLockKey-serialized transaction with active owner check, optional
// idempotency replay/save, and expected_state_version verification.
func (s *Service) DeleteSeriesDefaultAgent(
	ctx context.Context,
	input DeleteSeriesDefaultAgentInput,
) (bool, error) {
	seriesID := strings.TrimSpace(input.CalendarSeriesID)
	if !s.canBeginTx() || strings.TrimSpace(input.OwnerAccountID) == "" || !ValidCalendarSeriesID(seriesID) {
		return false, fmt.Errorf("%w: invalid calendar_series_id", ErrInvalidInput)
	}
	if input.ExpectedStateVersion != "" && !ValidSeriesDefaultStateVersion(seriesID, input.ExpectedStateVersion) {
		return false, fmt.Errorf("%w: invalid expected_state_version for calendar_series_id", ErrInvalidInput)
	}

	var deleted bool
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
				CalendarSeriesID     string `json:"calendar_series_id"`
				ExpectedStateVersion string `json:"expected_state_version,omitempty"`
			}{
				Action:               "series_default_delete",
				TenantID:             input.TenantID,
				OwnerActorID:         input.OwnerActorID,
				CalendarSeriesID:     seriesID,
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
				var saved struct {
					Deleted bool `json:"deleted"`
				}
				if err := json.Unmarshal(replay.Body, &saved); err != nil {
					return fmt.Errorf("decode series default delete replay: %w", err)
				}
				deleted = saved.Deleted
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

		var existing *SeriesTemplateDefault
		if row, rowErr := q.GetMeetingSeriesTemplateDefault(ctx, store.GetMeetingSeriesTemplateDefaultParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CalendarSeriesID: seriesID,
		}); rowErr == nil {
			d := SeriesTemplateDefault{
				CalendarSeriesID: row.CalendarSeriesID,
				TemplateID:       row.TemplateID,
				LengthMode:       LengthMode(row.LengthMode),
				DefaultFolderID:  row.DefaultFolderID.String,
				UpdatedAt:        row.UpdatedAt.Time.UTC(),
			}
			existing = &d
		} else if !errors.Is(rowErr, pgx.ErrNoRows) {
			return fmt.Errorf("read existing series default: %w", rowErr)
		}

		liveVersion := SeriesDefaultStateVersion(seriesID, existing)
		if input.ExpectedStateVersion != "" &&
			subtle.ConstantTimeCompare([]byte(input.ExpectedStateVersion), []byte(liveVersion)) != 1 {
			return &VersionConflictError{CurrentStateVersion: liveVersion}
		}
		if existing == nil {
			return ErrNotFound
		}

		if _, err := q.DeleteMeetingSeriesTemplateDefault(ctx, store.DeleteMeetingSeriesTemplateDefaultParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CalendarSeriesID: seriesID,
		}); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return fmt.Errorf("delete series default: %w", err)
		}
		deleted = true

		if input.OperationID != "" {
			body, err := json.Marshal(struct {
				Deleted bool `json:"deleted"`
			}{Deleted: true})
			if err != nil {
				return fmt.Errorf("encode series default delete replay: %w", err)
			}
			if err := idempotency.Save(ctx, tx, idemKey, reqHash, idempotency.Record{
				ResourceID: seriesID,
				Status:     http.StatusOK,
				Body:       body,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return false, err
	}
	return deleted, nil
}
