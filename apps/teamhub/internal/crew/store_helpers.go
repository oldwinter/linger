package crew

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type ownerStore struct {
	q            *store.Queries
	tenantID     string
	ownerActorID string
}

func scopeOwner(q *store.Queries, tenantID, ownerActorID string) ownerStore {
	return ownerStore{q: q, tenantID: tenantID, ownerActorID: ownerActorID}
}

func (o ownerStore) suggestion(ctx context.Context, id string) (store.CrewSuggestion, error) {
	return o.q.GetCrewSuggestionByID(ctx, store.GetCrewSuggestionByIDParams{
		ID: id, TenantID: o.tenantID, OwnerActorID: o.ownerActorID,
	})
}

func (o ownerStore) revision(ctx context.Context, id string) (store.CrewRevision, error) {
	return o.q.GetCrewRevisionByID(ctx, store.GetCrewRevisionByIDParams{
		ID: id, TenantID: o.tenantID, OwnerActorID: o.ownerActorID,
	})
}

func (o ownerStore) evidence(ctx context.Context, now time.Time) (EvidenceBundle, error) {
	return ExtractEvidence(ctx, o.q, o.tenantID, o.ownerActorID, DefaultWindowDays, now)
}

func (o ownerStore) updatePrefs(
	ctx context.Context,
	proactive bool,
	snoozed pgtype.Timestamptz,
	preferred, declined []string,
) (store.CrewOwnerState, error) {
	return o.q.UpdateCrewOwnerPreferences(ctx, store.UpdateCrewOwnerPreferencesParams{
		TenantID:           o.tenantID,
		OwnerActorID:       o.ownerActorID,
		ProactiveEnabled:   proactive,
		SnoozedUntil:       snoozed,
		PreferredTemplates: preferred,
		DeclinedMatterKeys: declined,
	})
}

func getOwnerState(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string) (store.CrewOwnerState, error) {
	return queries.GetCrewOwnerState(ctx, store.GetCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
}

func lockOwnerState(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string) (store.CrewOwnerState, error) {
	return queries.LockCrewOwnerState(ctx, store.LockCrewOwnerStateParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
}

func ownerStateFromAllocatedToken(row store.AllocateCrewDiagnosisTokenRow) store.CrewOwnerState {
	return store.CrewOwnerState{
		TenantID:                         row.TenantID,
		OwnerActorID:                     row.OwnerActorID,
		StateVersion:                     row.StateVersion,
		ProactiveEnabled:                 row.ProactiveEnabled,
		SnoozedUntil:                     row.SnoozedUntil,
		PreferredTemplates:               row.PreferredTemplates,
		DeclinedMatterKeys:               row.DeclinedMatterKeys,
		LastEvaluatedEvidenceFingerprint: row.LastEvaluatedEvidenceFingerprint,
		LastProactiveCheckedAt:           row.LastProactiveCheckedAt,
		UpdatedAt:                        row.AllocatedAt,
	}
}

func listOwnerSuggestions(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string) ([]store.CrewSuggestion, error) {
	return queries.ListCrewSuggestionsByOwner(ctx, store.ListCrewSuggestionsByOwnerParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
}

func loadOwnerHelpers(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string) ([]store.ListOwnerCrewHelpersRow, map[string]HelperRecord, error) {
	rows, err := queries.ListOwnerCrewHelpers(ctx, store.ListOwnerCrewHelpersParams{
		TenantID: tenantID, OwnerActorID: ownerActorID,
	})
	if err != nil {
		return nil, nil, err
	}
	byID := make(map[string]HelperRecord, len(rows))
	for _, h := range rows {
		byID[h.ActorID] = HelperRecord{
			ActorID:     h.ActorID,
			DisplayName: h.DisplayName,
			Description: h.Description,
			Status:      h.Status,
			AvatarKey:   h.AvatarKey.String,
		}
	}
	return rows, byID, nil
}

func loadCrewState(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string) ([]httpapi.CrewGroup, []httpapi.CrewScenario, error) {
	return loadActiveGroupsAndScenarios(ctx, queries, tenantID, ownerActorID)
}

func lookupIdem(ctx context.Context, tx pgx.Tx, opKey idempotency.Key, reqHash []byte) (idempotency.Record, bool, error) {
	rec, found, err := idempotency.Lookup(ctx, tx, opKey, reqHash)
	if errors.Is(err, idempotency.ErrConflict) {
		return idempotency.Record{}, false, ErrIdempotencyConflict
	}
	return rec, found, err
}
