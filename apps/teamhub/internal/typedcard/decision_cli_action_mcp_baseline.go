package typedcard

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// HumanInitiatedCliActionCodeMcpToolsBaselineApprove is the only Tier C
// cli_action_confirmation action a Human Computer owner may initiate directly
// without an Agent requesting it.
const HumanInitiatedCliActionCodeMcpToolsBaselineApprove = "mcp.tools_baseline.approve"

// ErrHumanConfirmationRoomUnavailable reports that the Human Computer owner has
// no active non-deleted Room in the workspace to host a confirmation card.
var ErrHumanConfirmationRoomUnavailable = errors.New("no active room available for human confirmation")

// HumanCliActionConfirmationResult describes a Tier C cli_action_confirmation
// card created or reused for a Human Computer owner.
type HumanCliActionConfirmationResult struct {
	DecisionID    string
	RoomID        string
	MessageID     string
	CardVersion   int64
	Status        string
	ExpiresAt     *time.Time
	PayloadDigest string
	View          CliActionConfirmationView
	Replay        bool
}

// CreateHumanCliActionConfirmation creates (or reuses an identical pending)
// Tier C cli_action_confirmation decision card owned and decided by the Human
// owner of computerID. Only HumanInitiatedCliActionCodeMcpToolsBaselineApprove
// is permitted on this human-initiated path; all other Tier C actions require
// an active Agent-Sponsor binding.
func (s *Service) CreateHumanCliActionConfirmation(
	ctx context.Context,
	tenantID, humanActorID, computerID string,
	confirmation CliActionConfirmationDecision,
) (HumanCliActionConfirmationResult, error) {
	if s == nil || s.pool == nil {
		return HumanCliActionConfirmationResult{}, ErrForbidden
	}
	tenantID = strings.TrimSpace(tenantID)
	humanActorID = strings.TrimSpace(humanActorID)
	computerID = strings.TrimSpace(computerID)
	if tenantID == "" || humanActorID == "" || computerID == "" {
		return HumanCliActionConfirmationResult{}, ErrInvalid
	}
	if confirmation.Request.ActionCode != HumanInitiatedCliActionCodeMcpToolsBaselineApprove {
		return HumanCliActionConfirmationResult{}, ErrForbidden
	}
	if subtle.ConstantTimeCompare([]byte(strings.TrimSpace(confirmation.Request.ComputerID)), []byte(computerID)) != 1 ||
		subtle.ConstantTimeCompare([]byte(strings.TrimSpace(confirmation.Request.SponsorActorID)), []byte(humanActorID)) != 1 {
		return HumanCliActionConfirmationResult{}, ErrForbidden
	}

	draft, err := confirmation.draft()
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	cliReq, ok := draft.request.(CliActionConfirmationRequest)
	if !ok {
		return HumanCliActionConfirmationResult{}, ErrInvalid
	}
	cliView, ok := draft.view.(CliActionConfirmationView)
	if !ok {
		return HumanCliActionConfirmationResult{}, ErrInvalid
	}
	requestJSON, err := json.Marshal(cliReq)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	viewJSON, err := json.Marshal(cliView)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	sealedRequestJSON, payloadDigest, err := sealDecisionRequestEnvelope(
		draft.kind,
		viewJSON,
		requestJSON,
		TriggerSourceForeground,
	)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}

	tx, err := s.beginTx(ctx)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)

	if err := verifyHumanCliActionOwnership(ctx, tx, tenantID, humanActorID, computerID); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}

	var (
		roomID          string
		humanActor      store.Actor
		excludedRoomIDs = []string{}
	)
	const maxRoomSelectionAttempts = 8
	for attempt := 0; attempt < maxRoomSelectionAttempts; attempt++ {
		var candidateRoomID string
		err = tx.QueryRow(ctx, `SELECT room.id
 FROM rooms room
 JOIN active_room_members member
   ON member.room_id = room.id
  AND member.tenant_id = room.tenant_id
 WHERE room.tenant_id = $1
   AND member.actor_id = $2
   AND room.deletion_started_at IS NULL
   AND room.deleted_at IS NULL
   AND room.archived_at IS NULL
   AND room.parent_room_id IS NULL
   AND room.side_chat_of_room_id IS NULL
   AND room_actor_participating(room.id, $2) IS TRUE
   AND (cardinality($3::text[]) = 0 OR NOT (room.id = ANY($3::text[])))
 ORDER BY (room.direct_human_actor_id IS NOT DISTINCT FROM $2 AND room.direct_agent_actor_id IS NOT NULL) DESC,
          room.created_at ASC,
          room.id ASC
 LIMIT 1`, tenantID, humanActorID, excludedRoomIDs).Scan(&candidateRoomID)
		if errors.Is(err, pgx.ErrNoRows) {
			return HumanCliActionConfirmationResult{}, ErrHumanConfirmationRoomUnavailable
		}
		if err != nil {
			return HumanCliActionConfirmationResult{}, err
		}

		// Isolate candidate room lock acquisition inside a savepoint so if
		// post-lock re-verification discovers a concurrent archive, leave,
		// removal, or deletion, rolling back the savepoint releases both
		// pg_advisory_xact_lock and FOR NO KEY UPDATE locks on the stale
		// candidate before advancing to the next room (preventing 40P01
		// lock-order inversion deadlocks with multi-room transactions).
		attemptTx, err := tx.Begin(ctx)
		if err != nil {
			return HumanCliActionConfirmationResult{}, err
		}
		attemptQueries := store.New(attemptTx)
		if err := attemptQueries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+candidateRoomID); err != nil {
			_ = attemptTx.Rollback(ctx)
			return HumanCliActionConfirmationResult{}, err
		}
		if err := attemptQueries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
			TenantID: tenantID, RoomIds: []string{candidateRoomID},
		}); err != nil {
			_ = attemptTx.Rollback(ctx)
			return HumanCliActionConfirmationResult{}, err
		}
		// Re-verify all participation and lifecycle invariants under the room
		// lock so a concurrent archive, leave, removal, or deletion cannot
		// strand the confirmation card in an unusable Room.
		var stillEligible bool
		err = attemptTx.QueryRow(ctx, `SELECT EXISTS (
 SELECT 1
 FROM rooms room
 JOIN active_room_members member
   ON member.room_id = room.id
  AND member.tenant_id = room.tenant_id
 WHERE room.id = $1
   AND room.tenant_id = $2
   AND member.actor_id = $3
   AND room.deletion_started_at IS NULL
   AND room.deleted_at IS NULL
   AND room.archived_at IS NULL
   AND room.parent_room_id IS NULL
   AND room.side_chat_of_room_id IS NULL
   AND room_actor_participating(room.id, $3) IS TRUE
)`, candidateRoomID, tenantID, humanActorID).Scan(&stillEligible)
		if err != nil {
			_ = attemptTx.Rollback(ctx)
			return HumanCliActionConfirmationResult{}, err
		}
		if !stillEligible {
			if rbErr := attemptTx.Rollback(ctx); rbErr != nil {
				return HumanCliActionConfirmationResult{}, rbErr
			}
			excludedRoomIDs = append(excludedRoomIDs, candidateRoomID)
			continue
		}
		actorRow, actorErr := attemptQueries.GetHumanRoomMemberActor(ctx, store.GetHumanRoomMemberActorParams{
			RoomID: candidateRoomID, ActorID: humanActorID, TenantID: tenantID, Kind: "human",
		})
		if errors.Is(actorErr, pgx.ErrNoRows) {
			if rbErr := attemptTx.Rollback(ctx); rbErr != nil {
				return HumanCliActionConfirmationResult{}, rbErr
			}
			excludedRoomIDs = append(excludedRoomIDs, candidateRoomID)
			continue
		}
		if actorErr != nil {
			_ = attemptTx.Rollback(ctx)
			return HumanCliActionConfirmationResult{}, actorErr
		}
		if err := attemptTx.Commit(ctx); err != nil {
			return HumanCliActionConfirmationResult{}, err
		}
		roomID = candidateRoomID
		humanActor = actorRow
		break
	}
	if roomID == "" {
		return HumanCliActionConfirmationResult{}, ErrHumanConfirmationRoomUnavailable
	}

	if err := queries.AcquireAdvisoryTransactionLock(ctx, "cli-action-confirmation|"+humanActorID+"|"+cliReq.ActionDigest); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	var (
		reused         HumanCliActionConfirmationResult
		reusedExpires  pgtype.Timestamptz
		reusedViewJSON json.RawMessage
		reusedReqJSON  json.RawMessage
	)
	err = tx.QueryRow(ctx, `SELECT decision.id, decision.room_id, decision.message_id, card.version, decision.status, decision.expires_at, decision.view, decision.request
 FROM decisions decision
 JOIN message_cards card ON card.message_id = decision.message_id
 WHERE decision.tenant_id = $1
   AND decision.requested_by_actor_id = $2
   AND decision.decider_actor_id = $2
   AND decision.kind = 'cli_action_confirmation'
   AND decision.request->>'action_digest' = $3
   AND decision.room_id = $4
   AND decision.status = 'pending'
   AND (decision.expires_at IS NULL OR decision.expires_at > clock_timestamp())
 ORDER BY decision.created_at DESC
 LIMIT 1`,
		tenantID, humanActorID, cliReq.ActionDigest, roomID,
	).Scan(
		&reused.DecisionID,
		&reused.RoomID,
		&reused.MessageID,
		&reused.CardVersion,
		&reused.Status,
		&reusedExpires,
		&reusedViewJSON,
		&reusedReqJSON,
	)
	if err == nil {
		if reusedExpires.Valid {
			exp := reusedExpires.Time.UTC()
			reused.ExpiresAt = &exp
		}
		if len(reusedViewJSON) > 0 {
			_ = json.Unmarshal(reusedViewJSON, &reused.View)
		} else {
			reused.View = cliView
		}
		if reusedDigest, _, ok := extractDecisionPayloadMetaStrict(reusedReqJSON); ok {
			reused.PayloadDigest = reusedDigest
		}
		reused.Replay = true
		if err := tx.Commit(ctx); err != nil {
			return HumanCliActionConfirmationResult{}, err
		}
		return reused, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return HumanCliActionConfirmationResult{}, err
	}

	content, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "text", Content: draft.text},
	})
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	message, err := messagecreation.Persist(ctx, queries, messagecreation.Draft{
		TenantID: tenantID,
		RoomID:   roomID,
		Author:   humanActor,
		Content:  content,
		Card: &messagecreation.Card{
			DecisionOwnerActorID: humanActor.ID,
			CardType:             "personal_notice",
			Intent:               "decision_requested",
		},
	})
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	insert := store.InsertDecisionParams{
		ID:                 idgen.New("decision"),
		TenantID:           tenantID,
		RoomID:             roomID,
		MessageID:          message.Message.ID,
		Kind:               draft.kind,
		RequestedByActorID: humanActor.ID,
		DeciderActorID:     humanActor.ID,
		Request:            sealedRequestJSON,
		View:               viewJSON,
		LifetimeSeconds:    draft.lifetime.Seconds(),
	}
	expiresAt, err := queries.InsertDecision(ctx, insert)
	if err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	if expiresAt.Valid {
		if err := s.insertJobTx(ctx, tx, DecisionExpireArgs{DecisionID: insert.ID}, &river.InsertOpts{ScheduledAt: expiresAt.Time}); err != nil {
			return HumanCliActionConfirmationResult{}, err
		}
	}
	if _, err := publishCardMessage(ctx, queries, message); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	var cardVersion int64
	if err := tx.QueryRow(ctx, `SELECT version FROM message_cards WHERE message_id=$1`, message.Message.ID).Scan(&cardVersion); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return HumanCliActionConfirmationResult{}, err
	}
	var expiresAtPtr *time.Time
	if expiresAt.Valid {
		exp := expiresAt.Time.UTC()
		expiresAtPtr = &exp
	}
	return HumanCliActionConfirmationResult{
		DecisionID:    insert.ID,
		RoomID:        roomID,
		MessageID:     message.Message.ID,
		CardVersion:   cardVersion,
		Status:        "pending",
		ExpiresAt:     expiresAtPtr,
		PayloadDigest: payloadDigest,
		View:          cliView,
	}, nil
}

func verifyHumanCliActionOwnership(
	ctx context.Context,
	q cliActionOwnershipQuerier,
	tenantID, humanActorID, computerID string,
) error {
	if q == nil ||
		strings.TrimSpace(tenantID) == "" ||
		strings.TrimSpace(humanActorID) == "" ||
		strings.TrimSpace(computerID) == "" {
		return ErrForbidden
	}
	var actorKind string
	err := q.QueryRow(ctx, `SELECT kind FROM actors WHERE id=$1 AND tenant_id=$2`,
		humanActorID, tenantID).Scan(&actorKind)
	if errors.Is(err, pgx.ErrNoRows) || actorKind != "human" {
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		return ErrForbidden
	}
	if err != nil {
		return err
	}
	var (
		ownerActorID string
		status       string
	)
	err = q.QueryRow(ctx, `SELECT owner_actor_id, status FROM local_computers
 WHERE computer_id=$1 AND owner_tenant_id=$2 AND removed_at IS NULL`,
		computerID, tenantID).Scan(&ownerActorID, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrForbidden
	}
	if err != nil {
		return err
	}
	if status == "removed" || subtle.ConstantTimeCompare([]byte(ownerActorID), []byte(humanActorID)) != 1 {
		return ErrForbidden
	}
	return nil
}
