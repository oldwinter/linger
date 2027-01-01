package meetingworkspace

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TemplateDeleteSeriesRef identifies one recurring calendar series default
// referencing a summary template for deterministic cascade-impact digests.
type TemplateDeleteSeriesRef struct {
	CalendarSeriesID string     `json:"s"`
	LengthMode       LengthMode `json:"l"`
	DefaultFolderID  string     `json:"f,omitempty"`
}

// TemplateInspection summarizes one template and its exact cascading workspace
// references for dry-run previews and Tier C delete confirmation cards.
type TemplateInspection struct {
	Template               Template
	StateVersion           string
	IsDefaultInPreferences bool
	SeriesDefaultCount     int
	SeriesDefaultRefs      []TemplateDeleteSeriesRef
	SummaryConfigCount     int
	SummaryConfigIDs       []string
	CascadeDigest          string
}

// TemplateDeleteResult records the exact cascade counts applied atomically by
// DeleteTemplateAgent after TOCTOU verification.
type TemplateDeleteResult struct {
	DefaultReset          bool
	SeriesDefaultsRemoved int
	SummaryConfigsReset   int
}

const templateDeleteCascadeDigestPrefix = "mtplcas1:"

// TemplateDeleteCascadeDigest computes the deterministic SHA-256 digest
// (`mtplcas1:<64-hex>`) binding every workspace resource that deleting
// templateID would mutate: preferences default reset, recurring series
// defaults removed, and per-meeting summary configs reset.
func TemplateDeleteCascadeDigest(
	templateID string,
	defaultInPreferences bool,
	seriesRefs []TemplateDeleteSeriesRef,
	summaryConfigIDs []string,
) string {
	normSeries := make([]TemplateDeleteSeriesRef, len(seriesRefs))
	copy(normSeries, seriesRefs)
	slices.SortFunc(normSeries, func(a, b TemplateDeleteSeriesRef) int {
		if c := strings.Compare(a.CalendarSeriesID, b.CalendarSeriesID); c != 0 {
			return c
		}
		if c := strings.Compare(string(a.LengthMode), string(b.LengthMode)); c != 0 {
			return c
		}
		return strings.Compare(a.DefaultFolderID, b.DefaultFolderID)
	})
	normSummaries := make([]string, len(summaryConfigIDs))
	copy(normSummaries, summaryConfigIDs)
	slices.Sort(normSummaries)

	payload, _ := json.Marshal(struct {
		Version              string                    `json:"v"`
		TemplateID           string                    `json:"t"`
		DefaultInPreferences bool                      `json:"d"`
		SeriesDefaults       []TemplateDeleteSeriesRef `json:"sd"`
		SummaryConfigIDs     []string                  `json:"sc"`
	}{
		Version:              "mtplcas1",
		TemplateID:           templateID,
		DefaultInPreferences: defaultInPreferences,
		SeriesDefaults:       normSeries,
		SummaryConfigIDs:     normSummaries,
	})
	sum := sha256.Sum256(payload)
	return templateDeleteCascadeDigestPrefix + hex.EncodeToString(sum[:])
}

// ValidTemplateDeleteCascadeDigest reports whether token matches
// `mtplcas1:<64-hex>`.
func ValidTemplateDeleteCascadeDigest(token string) bool {
	if !strings.HasPrefix(token, templateDeleteCascadeDigestPrefix) {
		return false
	}
	return isLowerHex(strings.TrimPrefix(token, templateDeleteCascadeDigestPrefix), 64)
}

type summaryConfigQueryRower interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

const (
	listSummaryConfigsForTemplateSQL = `SELECT capture_session_id
FROM public.meeting_summary_configs
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND template_id = $3
ORDER BY capture_session_id ASC`

	listSummaryConfigsForTemplateForUpdateSQL = `SELECT capture_session_id
FROM public.meeting_summary_configs
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND template_id = $3
ORDER BY capture_session_id ASC
FOR UPDATE`

	lockCustomTemplateForUpdateSQL = `SELECT 1
FROM public.meeting_summary_templates
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND id = $3
FOR UPDATE`

	lockPreferencesForUpdateSQL = `SELECT 1
FROM public.meeting_workspace_preferences
WHERE tenant_id = $1
  AND owner_actor_id = $2
FOR UPDATE`

	resetExactDefaultTemplateFromPreferencesSQL = `UPDATE public.meeting_workspace_preferences
SET default_template_id = 'auto',
    favorite_template_ids = COALESCE(
        (
            SELECT jsonb_agg(elem)
            FROM jsonb_array_elements(favorite_template_ids) AS elem
            WHERE elem #>> '{}' <> $3
        ),
        '[]'::jsonb
    ),
    updated_at = clock_timestamp()
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND default_template_id = $3`

	countRemainingPreferencesDefaultForTemplateSQL = `SELECT count(*)
FROM public.meeting_workspace_preferences
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND default_template_id = $3`

	listSeriesRefsForTemplateForUpdateSQL = `SELECT calendar_series_id, length_mode, COALESCE(default_folder_id, '')
FROM public.meeting_series_template_defaults
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND template_id = $3
ORDER BY calendar_series_id ASC
FOR UPDATE`

	deleteExactSeriesDefaultsForTemplateSQL = `DELETE FROM public.meeting_series_template_defaults
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND template_id = $3
  AND (calendar_series_id, length_mode, COALESCE(default_folder_id, '')) IN (
      SELECT unnest($4::text[]), unnest($5::text[]), unnest($6::text[])
  )`

	countRemainingSeriesDefaultsForTemplateSQL = `SELECT count(*)
FROM public.meeting_series_template_defaults
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND template_id = $3`

	resetExactSummaryConfigsForTemplateSQL = `UPDATE public.meeting_summary_configs
SET template_id = NULL
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND template_id = $3
  AND capture_session_id = ANY($4::text[])`

	countRemainingSummaryConfigsForTemplateSQL = `SELECT count(*)
FROM public.meeting_summary_configs
WHERE tenant_id = $1
  AND owner_actor_id = $2
  AND template_id = $3`
)

func lockCustomTemplateForShareTx(ctx context.Context, q *store.Queries, tenantID, ownerActorID, templateID string) error {
	if IsBuiltinTemplate(templateID) {
		return nil
	}
	if err := q.LockMeetingSummaryTemplateForShare(ctx, store.LockMeetingSummaryTemplateForShareParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		TemplateID:   templateID,
	}); err != nil {
		return fmt.Errorf("lock custom summary template for share: %w", err)
	}
	return nil
}

func listSeriesRefsForTemplateForUpdate(
	ctx context.Context,
	q summaryConfigQueryRower,
	tenantID, ownerActorID, templateID string,
) ([]TemplateDeleteSeriesRef, error) {
	rows, err := q.Query(ctx, listSeriesRefsForTemplateForUpdateSQL, tenantID, ownerActorID, templateID)
	if err != nil {
		return nil, fmt.Errorf("lock series defaults referencing template: %w", err)
	}
	defer rows.Close()

	refs := make([]TemplateDeleteSeriesRef, 0)
	for rows.Next() {
		var seriesID, mode, folderID string
		if err := rows.Scan(&seriesID, &mode, &folderID); err != nil {
			return nil, fmt.Errorf("scan locked series default: %w", err)
		}
		refs = append(refs, TemplateDeleteSeriesRef{
			CalendarSeriesID: seriesID,
			LengthMode:       LengthMode(mode),
			DefaultFolderID:  strings.TrimSpace(folderID),
		})
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate locked series defaults: %w", err)
	}
	return refs, nil
}

func listSummaryConfigIDsForTemplate(
	ctx context.Context,
	q summaryConfigQueryRower,
	tenantID, ownerActorID, templateID string,
	forUpdate bool,
) ([]string, error) {
	if q == nil {
		return []string{}, nil
	}
	sqlText := listSummaryConfigsForTemplateSQL
	if forUpdate {
		sqlText = listSummaryConfigsForTemplateForUpdateSQL
	}
	rows, err := q.Query(ctx, sqlText, tenantID, ownerActorID, templateID)
	if err != nil {
		return nil, fmt.Errorf("list summary configs referencing template: %w", err)
	}
	defer rows.Close()

	ids := make([]string, 0)
	for rows.Next() {
		var captureID string
		if err := rows.Scan(&captureID); err != nil {
			return nil, fmt.Errorf("scan summary config capture_session_id: %w", err)
		}
		ids = append(ids, captureID)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate summary configs referencing template: %w", err)
	}
	return ids, nil
}

func filterSeriesRefsForTemplate(rows []store.MeetingSeriesTemplateDefault, templateID string) []TemplateDeleteSeriesRef {
	refs := make([]TemplateDeleteSeriesRef, 0)
	for _, row := range rows {
		if row.TemplateID == templateID {
			refs = append(refs, TemplateDeleteSeriesRef{
				CalendarSeriesID: row.CalendarSeriesID,
				LengthMode:       LengthMode(row.LengthMode),
				DefaultFolderID:  strings.TrimSpace(row.DefaultFolderID.String),
			})
		}
	}
	return refs
}

// InspectTemplateAgent verifies active owner membership and loads one
// template together with its exact cascading references (preferences default,
// recurring series defaults, and per-meeting summary configs) and
// deterministic CascadeDigest from a consistent snapshot without mutating DB
// state.
func (s *Service) InspectTemplateAgent(
	ctx context.Context,
	tenantID, ownerActorID, templateID string,
) (TemplateInspection, error) {
	templateID = strings.TrimSpace(templateID)
	if !ValidTemplateID(templateID) {
		return TemplateInspection{}, fmt.Errorf("%w: invalid template_id", ErrInvalidInput)
	}

	inspectWith := func(q *store.Queries, rawQ summaryConfigQueryRower, ownerQ activeHumanOwnerQuerier) (TemplateInspection, error) {
		if ownerQ != nil {
			if err := verifyActiveHumanOwner(ctx, ownerQ, tenantID, ownerActorID); err != nil {
				return TemplateInspection{}, err
			}
		}
		prefs, err := s.readPreferencesTx(ctx, q, tenantID, ownerActorID)
		if err != nil {
			return TemplateInspection{}, err
		}
		tpl, err := s.resolveTemplateTx(ctx, q, tenantID, ownerActorID, templateID, prefs.FavoriteTemplateIDs)
		if err != nil {
			return TemplateInspection{}, err
		}
		seriesRows, err := q.ListMeetingSeriesTemplateDefaults(ctx, store.ListMeetingSeriesTemplateDefaultsParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if err != nil {
			return TemplateInspection{}, fmt.Errorf("inspect template series references: %w", err)
		}
		seriesRefs := filterSeriesRefsForTemplate(seriesRows, tpl.ID)
		summaryIDs, err := listSummaryConfigIDsForTemplate(ctx, rawQ, tenantID, ownerActorID, tpl.ID, false)
		if err != nil {
			return TemplateInspection{}, err
		}
		isDefault := prefs.DefaultTemplateID == tpl.ID
		return TemplateInspection{
			Template:               tpl,
			StateVersion:           TemplateStateVersion(tpl),
			IsDefaultInPreferences: isDefault,
			SeriesDefaultCount:     len(seriesRefs),
			SeriesDefaultRefs:      seriesRefs,
			SummaryConfigCount:     len(summaryIDs),
			SummaryConfigIDs:       summaryIDs,
			CascadeDigest:          TemplateDeleteCascadeDigest(tpl.ID, isDefault, seriesRefs, summaryIDs),
		}, nil
	}

	if s.pool == nil {
		return inspectWith(s.queries, nil, nil)
	}

	// Read all four tables under one RepeatableRead read-only snapshot so
	// template state and cascade references are mutually consistent.
	var inspection TemplateInspection
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	}, func(tx pgx.Tx) error {
		var txErr error
		inspection, txErr = inspectWith(store.New(tx), tx, tx)
		return txErr
	})
	if err != nil {
		return TemplateInspection{}, err
	}
	return inspection, nil
}

// DeleteTemplateAgent atomically verifies active owner membership, built-in
// immutability, expectedStateVersion, and expectedCascadeDigest inside a
// PreferencesLockKey + canonical row-lock transaction, then deletes the custom
// template and cleans up preferences, recurring series defaults, and
// per-meeting summary configs.
//
// Lock order matches UpdatePreferences, PutSeriesDefault, and
// ConfirmWebSummaryConfig to remain deadlock-free and phantom-free:
// PreferencesLockKey -> meeting_summary_templates (FOR UPDATE) ->
// meeting_workspace_preferences (FOR UPDATE) ->
// meeting_series_template_defaults (ORDER BY calendar_series_id ASC FOR UPDATE) ->
// meeting_summary_configs (ORDER BY capture_session_id ASC FOR UPDATE).
func (s *Service) DeleteTemplateAgent(
	ctx context.Context,
	tenantID, ownerActorID, templateID, expectedStateVersion, expectedCascadeDigest string,
) (TemplateDeleteResult, error) {
	templateID = strings.TrimSpace(templateID)
	if !s.canBeginTx() ||
		!ValidTemplateID(templateID) ||
		!ValidTemplateStateVersion(templateID, expectedStateVersion) ||
		!ValidTemplateDeleteCascadeDigest(expectedCascadeDigest) {
		return TemplateDeleteResult{}, fmt.Errorf("%w: invalid template delete parameters", ErrInvalidInput)
	}
	if IsBuiltinTemplate(templateID) {
		return TemplateDeleteResult{}, ErrBuiltinTemplateImmutable
	}

	var result TemplateDeleteResult
	err := s.runTx(ctx, func(tx pgx.Tx) error {
		if err := verifyActiveHumanOwner(ctx, tx, tenantID, ownerActorID); err != nil {
			return err
		}
		q := store.New(tx)
		if err := q.AcquireAdvisoryTransactionLock(ctx, PreferencesLockKey(tenantID, ownerActorID)); err != nil {
			return err
		}
		// 1. Lock meeting_summary_templates FOR UPDATE first so concurrent
		// ConfirmWebSummaryConfig / PutSeriesDefault / UpdatePreferences
		// (which lock meeting_summary_templates FOR SHARE first) cannot bind
		// new references while we verify cascade impact and delete.
		var locked int
		if err := tx.QueryRow(ctx, lockCustomTemplateForUpdateSQL, tenantID, ownerActorID, templateID).Scan(&locked); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return fmt.Errorf("lock custom template for delete: %w", err)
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

		// 2. Lock meeting_workspace_preferences FOR UPDATE if a row exists.
		// When the owner has never saved preferences (pgx.ErrNoRows), we
		// intentionally avoid inserting a spurious preferences row: every
		// meeting_workspace_preferences writer (v0/Agent UpdatePreferences,
		// SetTemplateFavorite, UpsertSpeaker, DeleteTemplate*) acquires the
		// same cross-replica PreferencesLockKey advisory xact lock first, AND
		// v0/Agent UpdatePreferences additionally lock custom templates
		// FOR SHARE before writing, so no concurrent writer can insert a row
		// referencing templateID while this transaction holds both locks.
		var prefLocked int
		if err := tx.QueryRow(ctx, lockPreferencesForUpdateSQL, tenantID, ownerActorID).Scan(&prefLocked); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("lock preferences for delete TOCTOU: %w", err)
		}
		prefs, err := s.readPreferencesTx(ctx, q, tenantID, ownerActorID)
		if err != nil {
			return err
		}

		// 3. Lock referencing meeting_series_template_defaults ORDER BY calendar_series_id ASC FOR UPDATE.
		seriesRefs, err := listSeriesRefsForTemplateForUpdate(ctx, tx, tenantID, ownerActorID, templateID)
		if err != nil {
			return err
		}

		// 4. Lock referencing meeting_summary_configs ORDER BY capture_session_id ASC FOR UPDATE.
		summaryIDs, err := listSummaryConfigIDsForTemplate(ctx, tx, tenantID, ownerActorID, templateID, true)
		if err != nil {
			return err
		}

		isDefault := prefs.DefaultTemplateID == templateID
		liveCascadeDigest := TemplateDeleteCascadeDigest(templateID, isDefault, seriesRefs, summaryIDs)
		if subtle.ConstantTimeCompare([]byte(liveCascadeDigest), []byte(expectedCascadeDigest)) != 1 {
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
		// Belt-and-suspenders: reset meeting_workspace_preferences ONLY when
		// the approved cascade digest bound default_in_preferences=true, verify
		// RowsAffected == 1, and always assert zero remaining preferences rows
		// referencing templateID before commit (so an absent preferences row is
		// never created and an unbound default can never be silently cleared).
		if isDefault {
			tag, err := tx.Exec(ctx, resetExactDefaultTemplateFromPreferencesSQL, tenantID, ownerActorID, templateID)
			if err != nil {
				return fmt.Errorf("clean template from preferences: %w", err)
			}
			if tag.RowsAffected() != 1 {
				return &VersionConflictError{CurrentStateVersion: liveVersion}
			}
		}
		var remainingPrefs int64
		if err := tx.QueryRow(ctx, countRemainingPreferencesDefaultForTemplateSQL, tenantID, ownerActorID, templateID).Scan(&remainingPrefs); err != nil {
			return fmt.Errorf("verify remaining preferences for template: %w", err)
		}
		if remainingPrefs != 0 {
			return &VersionConflictError{CurrentStateVersion: liveVersion}
		}

		// Belt-and-suspenders: delete ONLY the exact locked series default tuples
		// (calendar_series_id, length_mode, default_folder_id) and assert zero
		// remaining references to templateID before commit.
		if len(seriesRefs) > 0 {
			seriesIDs := make([]string, len(seriesRefs))
			seriesModes := make([]string, len(seriesRefs))
			seriesFolders := make([]string, len(seriesRefs))
			for i, ref := range seriesRefs {
				seriesIDs[i] = ref.CalendarSeriesID
				seriesModes[i] = string(ref.LengthMode)
				seriesFolders[i] = ref.DefaultFolderID
			}
			tag, err := tx.Exec(ctx, deleteExactSeriesDefaultsForTemplateSQL, tenantID, ownerActorID, templateID, seriesIDs, seriesModes, seriesFolders)
			if err != nil {
				return fmt.Errorf("clean exact locked series defaults: %w", err)
			}
			if tag.RowsAffected() != int64(len(seriesIDs)) {
				return &VersionConflictError{CurrentStateVersion: liveVersion}
			}
		}
		var remainingSeries int64
		if err := tx.QueryRow(ctx, countRemainingSeriesDefaultsForTemplateSQL, tenantID, ownerActorID, templateID).Scan(&remainingSeries); err != nil {
			return fmt.Errorf("verify remaining series defaults for template: %w", err)
		}
		if remainingSeries != 0 {
			return &VersionConflictError{CurrentStateVersion: liveVersion}
		}

		// Belt-and-suspenders: reset ONLY the exact locked summary config IDs
		// and assert zero remaining references to templateID before commit.
		if len(summaryIDs) > 0 {
			tag, err := tx.Exec(ctx, resetExactSummaryConfigsForTemplateSQL, tenantID, ownerActorID, templateID, summaryIDs)
			if err != nil {
				return fmt.Errorf("clean exact locked summary configs: %w", err)
			}
			if tag.RowsAffected() != int64(len(summaryIDs)) {
				return &VersionConflictError{CurrentStateVersion: liveVersion}
			}
		}
		var remainingSummaries int64
		if err := tx.QueryRow(ctx, countRemainingSummaryConfigsForTemplateSQL, tenantID, ownerActorID, templateID).Scan(&remainingSummaries); err != nil {
			return fmt.Errorf("verify remaining summary configs for template: %w", err)
		}
		if remainingSummaries != 0 {
			return &VersionConflictError{CurrentStateVersion: liveVersion}
		}

		result = TemplateDeleteResult{
			DefaultReset:          isDefault,
			SeriesDefaultsRemoved: len(seriesRefs),
			SummaryConfigsReset:   len(summaryIDs),
		}
		return nil
	})
	if err != nil {
		return TemplateDeleteResult{}, err
	}
	return result, nil
}

func (s *Service) putSeriesDefaultTx(
	ctx context.Context,
	q *store.Queries,
	inTx bool,
	tenantID, ownerActorID, seriesID, templateID, lengthMode, folderID string,
) (SeriesTemplateDefault, error) {
	if folderID != "" {
		if _, err := q.VerifyOwnerDocumentFolder(ctx, store.VerifyOwnerDocumentFolderParams{
			FolderID:     folderID,
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		}); errors.Is(err, pgx.ErrNoRows) {
			return SeriesTemplateDefault{}, ErrNotFound
		} else if err != nil {
			return SeriesTemplateDefault{}, fmt.Errorf("verify series default folder: %w", err)
		}
	}
	if inTx {
		if err := lockCustomTemplateForShareTx(ctx, q, tenantID, ownerActorID, templateID); err != nil {
			return SeriesTemplateDefault{}, err
		}
	}
	prefs, err := s.readPreferencesTx(ctx, q, tenantID, ownerActorID)
	if err != nil {
		return SeriesTemplateDefault{}, err
	}
	tpl, err := s.resolveTemplateTx(ctx, q, tenantID, ownerActorID, templateID, prefs.FavoriteTemplateIDs)
	if err != nil {
		return SeriesTemplateDefault{}, err
	}
	mode := strings.TrimSpace(lengthMode)
	if mode == "" {
		mode = string(tpl.DefaultLengthMode)
	}
	if !ValidLengthMode(mode) {
		return SeriesTemplateDefault{}, fmt.Errorf("%w: invalid length_mode %q", ErrInvalidInput, mode)
	}
	row, err := q.UpsertMeetingSeriesTemplateDefault(ctx, store.UpsertMeetingSeriesTemplateDefaultParams{
		TenantID:         tenantID,
		OwnerActorID:     ownerActorID,
		CalendarSeriesID: seriesID,
		TemplateID:       tpl.ID,
		LengthMode:       mode,
		DefaultFolderID:  optionalText(folderID),
	})
	if err != nil {
		return SeriesTemplateDefault{}, fmt.Errorf("upsert series default: %w", err)
	}
	return SeriesTemplateDefault{
		CalendarSeriesID: row.CalendarSeriesID,
		TemplateID:       row.TemplateID,
		LengthMode:       LengthMode(row.LengthMode),
		DefaultFolderID:  row.DefaultFolderID.String,
		UpdatedAt:        row.UpdatedAt.Time.UTC(),
	}, nil
}
