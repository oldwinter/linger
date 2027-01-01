package agentregistry

import (
	"context"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (s *Service) beginReadOnlyHelperTx(ctx context.Context) (pgx.Tx, *store.Queries, error) {
	opts := pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}
	tx, err := s.pool.BeginTx(ctx, opts)
	if err != nil {
		return nil, nil, err
	}
	return tx, store.New(tx), nil
}

func loadTenantActorByID(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	actorID string,
) (store.Actor, error) {
	params := store.GetActorParams{ID: actorID, TenantID: tenantID}
	return queries.GetActor(ctx, params)
}

func loadAgentRegistrationRow(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	actorID string,
) (store.GetAgentRegistrationRow, error) {
	params := store.GetAgentRegistrationParams{
		ActorID:  actorID,
		TenantID: tenantID,
	}
	return queries.GetAgentRegistration(ctx, params)
}

func lockAgentRegistrationRow(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	actorID string,
) (store.GetAgentRegistrationForUpdateRow, error) {
	params := store.GetAgentRegistrationForUpdateParams{
		ActorID:  actorID,
		TenantID: tenantID,
	}
	return queries.GetAgentRegistrationForUpdate(ctx, params)
}

func loadSingleAgentAvatarVersion(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	actorID string,
) (map[string]string, error) {
	actorIDs := []string{actorID}
	return AgentAvatarImageVersions(ctx, queries, tenantID, actorIDs)
}

func lockAgentUpdateAdvisory(ctx context.Context, queries *store.Queries, tenantID, actorID string) error {
	lockKey := tenantID + "|agent-update|" + actorID
	return queries.AcquireAdvisoryTransactionLock(ctx, lockKey)
}

func lockAgentSponsorAdvisory(ctx context.Context, queries *store.Queries, sponsorActorID string) error {
	lockKey := "agent-sponsor|" + sponsorActorID
	return queries.AcquireAdvisoryTransactionLock(ctx, lockKey)
}

func broadcastTenantAgentDirectoryUpdate(ctx context.Context, queries *store.Queries, tenantID string) error {
	err := createTenantAgentDirectoryDeliveries(ctx, queries, tenantID)
	return err
}

func findDirectRoom(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	humanActorID string,
	agentActorID string,
) (*string, error) {
	params := store.GetDirectRoomByPairParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
		AgentActorID: agentActorID,
	}
	directRoom, err := queries.GetDirectRoomByPair(ctx, params)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if directRoom.DeletedAt.Valid || directRoom.DeletionStartedAt.Valid {
		return nil, nil
	}
	id := directRoom.ID
	return &id, nil
}

func loadPendingDecisions(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	actorID string,
) ([]httpapi.HelperPendingDecision, error) {
	return loadAgentPendingDecisions(ctx, queries, tenantID, actorID)
}

func lookupIdempotentRecord(
	ctx context.Context,
	tx pgx.Tx,
	idemKey idempotency.Key,
	requestHash []byte,
) (idempotency.Record, bool, error) {
	return idempotency.Lookup(ctx, tx, idemKey, requestHash)
}

func idempotentReplay(record idempotency.Record) idempotency.Result {
	copied := append([]byte(nil), record.Body...)
	return idempotency.Result{
		Status: record.Status,
		Body:   copied,
		Replay: true,
	}
}

func reserveIdempotencyRecord(
	ctx context.Context,
	tx pgx.Tx,
	idemKey idempotency.Key,
	requestHash []byte,
	resourceID string,
	status int,
	body []byte,
) error {
	record := idempotency.Record{
		ResourceID: resourceID,
		Status:     status,
		Body:       body,
	}
	return idempotency.Reserve(ctx, tx, idemKey, requestHash, record)
}

func requireTargetAgentActorID(ptr *string) (string, error) {
	if ptr == nil {
		return "", ErrHelperInvalidInput
	}
	trimmed := strings.TrimSpace(*ptr)
	if trimmed == "" {
		return "", ErrHelperInvalidInput
	}
	return trimmed, nil
}

func createHelperAgent(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	tenantID string,
	sponsorActorID string,
	createReq httpapi.TenantAgentCreateRequest,
	followsAnotherMe bool,
) (string, []byte, error) {
	return insertTenantAgent(ctx, tx, queries, tenantID, sponsorActorID, createReq, followsAnotherMe)
}

func insertKnowledgeSource(
	ctx context.Context,
	queries *store.Queries,
	params store.CreateAgentKnowledgeSourceParams,
) (store.AgentKnowledgeSource, error) {
	return queries.CreateAgentKnowledgeSource(ctx, params)
}

func (s *Service) createGoal(
	ctx context.Context,
	accountID string,
	tenantID string,
	idemKey string,
	input workitem.CreateInput,
) (workitem.Result[workitem.Item], error) {
	if s.workItems == nil {
		return workitem.Result[workitem.Item]{}, ErrHelperInvalidInput
	}
	return s.workItems.CreateForHuman(ctx, accountID, tenantID, idemKey, input)
}

func requireSponsorHelperInTx(
	ctx context.Context,
	queries *store.Queries,
	accountID string,
	tenantID string,
	actorID string,
	allowArchived bool,
) (store.Actor, store.GetAgentRegistrationRow, error) {
	callerParams := store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: textValue(accountID),
	}
	caller, err := queries.GetHumanActor(ctx, callerParams)
	if errors.Is(err, pgx.ErrNoRows) {
		return store.Actor{}, store.GetAgentRegistrationRow{}, ErrHelperNotFound
	}
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationRow{}, err
	}
	reg, err := loadAgentRegistrationRow(ctx, queries, tenantID, actorID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && reg.Status == "revoked") {
		return store.Actor{}, store.GetAgentRegistrationRow{}, ErrHelperNotFound
	}
	if err != nil {
		return store.Actor{}, store.GetAgentRegistrationRow{}, err
	}
	if EffectiveRegistrationOwner(reg.UserArtifactOwnerActorID, reg.RepresentedHumanActorID, reg.CreatedByActorID) != caller.ID {
		return store.Actor{}, store.GetAgentRegistrationRow{}, collaboration.ErrAgentSponsorRequired
	}
	if !allowArchived && reg.Status != "active" {
		return store.Actor{}, store.GetAgentRegistrationRow{}, ErrAgentUpdateUnavailable
	}
	return caller, reg, nil
}

func checkSponsorHelperRead(
	ctx context.Context,
	queries *store.Queries,
	accountID string,
	tenantID string,
	actorID string,
) (store.Actor, store.GetAgentRegistrationRow, error) {
	return requireSponsorHelperInTx(ctx, queries, accountID, tenantID, actorID, true)
}

func helperPurposeText(value pgtype.Text) (string, bool) {
	if !value.Valid || value.String == "" {
		return "", false
	}
	return value.String, true
}

const (
	maxGoalTitleRunes      = 240
	maxCompleteForceReason = 500
)

func validateOptionalGoalTitle(raw *string) error {
	if raw == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*raw)
	if trimmed == "" {
		return nil
	}
	if !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > maxGoalTitleRunes {
		return ErrHelperInvalidInput
	}
	return nil
}

func (s *Service) completeHelperIdempotency(
	ctx context.Context,
	idemKey idempotency.Key,
	requestHash []byte,
	resourceID string,
	status int,
	body []byte,
) (idempotency.Result, error) {
	if idemKey.Key == "" {
		return idempotency.Result{Status: status, Body: body}, nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return idempotency.Result{}, err
	}
	defer tx.Rollback(ctx)
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return idempotency.Result{}, err
	}
	err = idempotency.Complete(ctx, tx, idemKey, idempotency.Record{
		ResourceID: resourceID,
		Status:     status,
		Body:       body,
	})
	if errors.Is(err, idempotency.ErrNotPending) {
		rec, found, lookupErr := idempotency.Lookup(ctx, tx, idemKey, requestHash)
		if lookupErr != nil {
			return idempotency.Result{}, lookupErr
		}
		if found && !rec.Reserved {
			if commitErr := tx.Commit(ctx); commitErr != nil {
				return idempotency.Result{}, commitErr
			}
			return idempotentReplay(rec), nil
		}
		return idempotency.Result{}, err
	}
	if err != nil {
		return idempotency.Result{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return idempotency.Result{}, err
	}
	return idempotency.Result{Status: status, Body: body}, nil
}

func (s *Service) deleteReservedHelperIdempotency(
	ctx context.Context,
	idemKey idempotency.Key,
) error {
	if idemKey.Key == "" {
		return nil
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := idempotency.Lock(ctx, tx, idemKey); err != nil {
		return err
	}
	if err := idempotency.DeleteReserved(ctx, tx, idemKey); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func isIdempotencyConflict(err error) bool {
	return errors.Is(err, idempotency.ErrConflict)
}
