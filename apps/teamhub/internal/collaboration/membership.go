package collaboration

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/tenantmembership"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	// ErrRoomOwnerRequired reports a Room change only an owner may make.
	ErrRoomOwnerRequired = errors.New("room owner role is required")
	// ErrLastRoomOwner reports a change that would leave a Room without an owner.
	ErrLastRoomOwner = errors.New("room must retain an owner")
	// ErrPendingCardDecision reports a member pending typed card work still needs.
	ErrPendingCardDecision = errors.New("room member is required by pending typed card work")
	// ErrAgentCannotOwnRoom reports an Agent named as a Room owner.
	ErrAgentCannotOwnRoom = errors.New("agent cannot own a room")
	// ErrAgentNotRegistered reports an Agent without an active registration.
	ErrAgentNotRegistered = errors.New("Agent is not actively registered")
	// ErrAgentSponsorRequired reports an Agent change only its Sponsor may make.
	ErrAgentSponsorRequired = errors.New("Agent Sponsor is required")
	// ErrDirectRoomImmutable reports a change to a Direct Room's members or metadata.
	ErrDirectRoomImmutable = errors.New("direct room membership and metadata are immutable")
	// ErrDirectRoomPeerInactive reports a Direct Room whose Agent is gone.
	ErrDirectRoomPeerInactive = errors.New("direct room peer is inactive")
	// ErrThreadImmutable reports a change to a Thread's members or metadata.
	ErrThreadImmutable = errors.New("thread room membership and metadata are immutable")
)

type roomMemberRecord struct {
	roomID, tenantID, actorID, role, addedByActorID string
	actorKind, actorDisplayName                     string
	adderKind, adderDisplayName                     string
	joinedAt, updatedAt                             pgtype.Timestamptz
}

func roomMemberModel(record roomMemberRecord) httpapi.RoomMember {
	return httpapi.RoomMember{
		RoomId: record.roomID,
		Actor: httpapi.ActorRef{
			Id: record.actorID, TenantId: record.tenantID,
			Kind: httpapi.ActorKind(record.actorKind), DisplayName: record.actorDisplayName,
		},
		Role: httpapi.RoomMemberRole(record.role),
		AddedBy: httpapi.ActorRef{
			Id: record.addedByActorID, TenantId: record.tenantID,
			Kind: httpapi.ActorKind(record.adderKind), DisplayName: record.adderDisplayName,
		},
		JoinedAt: record.joinedAt.Time, UpdatedAt: record.updatedAt.Time,
	}
}

func listRoomMemberModel(row store.ListRoomMembersForAccountRow, listedRoomID string) httpapi.RoomMember {
	return roomMemberModel(roomMemberRecord{
		roomID: listedRoomID, tenantID: row.TenantID, actorID: row.ActorID, role: row.Role,
		addedByActorID: row.AddedByActorID, actorKind: row.ActorKind, actorDisplayName: row.ActorDisplayName,
		adderKind: row.AdderKind, adderDisplayName: row.AdderDisplayName,
		joinedAt: row.JoinedAt, updatedAt: row.UpdatedAt,
	})
}

func lockedRoomMemberModel(row store.GetRoomMemberForUpdateRow) httpapi.RoomMember {
	return roomMemberModel(roomMemberRecord{
		roomID: row.RoomID, tenantID: row.TenantID, actorID: row.ActorID, role: row.Role,
		addedByActorID: row.AddedByActorID, actorKind: row.ActorKind, actorDisplayName: row.ActorDisplayName,
		adderKind: row.AdderKind, adderDisplayName: row.AdderDisplayName,
		joinedAt: row.JoinedAt, updatedAt: row.UpdatedAt,
	})
}

// AddedByAgent names the Agent that admits a member for its Sponsor's
// Account; Created reports that it also just created that member.
type AddedByAgent struct {
	ActorID string
	Created bool
}

// PutRoomMember takes the Room membership lock, then the Agent locks of the
// Actors it admits, so a concurrent Agent deletion cannot miss this admission
// in its Room scan. A new member gets a Room notice: by its Agent when by names
// one, saying it created and added the member when by.Created; otherwise by the
// caller.
func (s *Service) PutRoomMember(ctx context.Context, accountID, roomID, targetActorID string, role httpapi.RoomMemberRole, by AddedByAgent) (httpapi.RoomMember, []string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.RoomMember{}, nil, err
	}
	defer tx.Rollback(ctx)
	result, err := s.putRoomMemberTx(ctx, tx, accountID, roomID, targetActorID, role, by, false)
	if err != nil {
		return httpapi.RoomMember{}, nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.RoomMember{}, nil, err
	}
	return result.member, result.addedAgentIDs, nil
}

// RoomMemberAdditions identifies requested Actors newly admitted or already present.
type RoomMemberAdditions struct {
	Added          []string `json:"added"`
	AlreadyMembers []string `json:"already_members"`
}

// AddRoomMembers admits the requested Actors together and preserves existing roles.
func (s *Service) AddRoomMembers(ctx context.Context, accountID, roomID string, actorIDs []string, by AddedByAgent) (RoomMemberAdditions, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return RoomMemberAdditions{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	ids := slices.Compact(slices.Sorted(slices.Values(actorIDs)))
	if err := lockRoomAdmissions(ctx, tx, queries, accountID, roomID, ids); err != nil {
		return RoomMemberAdditions{}, err
	}
	result := RoomMemberAdditions{Added: []string{}, AlreadyMembers: []string{}}
	for _, id := range ids {
		write, err := s.putRoomMemberTx(ctx, tx, accountID, roomID, id, httpapi.Member, by, true)
		if err != nil {
			return RoomMemberAdditions{}, err
		}
		if write.added {
			result.Added = append(result.Added, id)
		} else {
			result.AlreadyMembers = append(result.AlreadyMembers, id)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return RoomMemberAdditions{}, err
	}
	return result, nil
}

// lockRoomAdmissions verifies caller Room access, takes the Room's membership
// lock, then acquires all Agent, membership-row, Context, and bound-Document
// locks for every Actor admitting ids touches before the first member write
// takes the rooms row lock; putRoomMemberTx takes the same locks again per Actor.
func lockRoomAdmissions(ctx context.Context, tx pgx.Tx, queries *store.Queries, accountID, roomID string, ids []string) error {
	tenantID, err := queries.GetRoomTenantID(ctx, roomID)
	if err != nil {
		return err
	}
	if err := roomcreation.LockMembership(ctx, queries, roomID); err != nil {
		return err
	}
	if err := rejectImmutableRoomSubtype(ctx, queries, roomID); err != nil {
		return err
	}
	sideChatIDs, err := queries.ListActiveStandardSideChatIDsByParentRoom(ctx, roomID)
	if err != nil {
		return err
	}
	if len(sideChatIDs) > 0 {
		if err := roomcreation.LockMemberships(ctx, queries, sideChatIDs...); err != nil {
			return err
		}
	}
	authority, err := queries.GetRoomOwnerAuthority(ctx, store.GetRoomOwnerAuthorityParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return err
	}
	if authority.TenantID != tenantID {
		return pgx.ErrNoRows
	}
	if len(ids) == 0 {
		return nil
	}
	var lockActorIDs []string
	for _, id := range ids {
		target, err := queries.GetActor(ctx, store.GetActorParams{ID: id, TenantID: tenantID})
		if err != nil {
			return err
		}
		touched, err := admissionActorIDs(ctx, queries, tenantID, target)
		if err != nil {
			return err
		}
		lockActorIDs = append(lockActorIDs, touched...)
	}
	lockActorIDs = slices.Compact(slices.Sorted(slices.Values(lockActorIDs)))
	if err := tenantmembership.LockAgents(ctx, queries, lockActorIDs...); err != nil {
		return err
	}
	allRoomIDs := append([]string{roomID}, sideChatIDs...)
	for _, lockedRoomID := range allRoomIDs {
		for _, actorID := range lockActorIDs {
			if err := lockRoomMembershipForUpdate(ctx, queries, lockedRoomID, actorID); err != nil {
				return err
			}
		}
	}
	if err := agentruntimestate.LockRoomMembershipContexts(ctx, queries, lockActorIDs, allRoomIDs); err != nil {
		return err
	}
	childThreadIDs, threadErr := queries.ListActiveChildThreadIDsByParentRooms(ctx, store.ListActiveChildThreadIDsByParentRoomsParams{
		ParentRoomIds: allRoomIDs, TenantID: tenantID,
	})
	if threadErr != nil {
		return threadErr
	}
	deliveryRoomIDs := append(append([]string(nil), allRoomIDs...), childThreadIDs...)
	if lockErr := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: tenantID, RoomIds: deliveryRoomIDs,
	}); lockErr != nil {
		return lockErr
	}
	roomDocumentIDs, err := queries.ListRoomBoundDocumentIDsForLock(ctx, roomID)
	if err != nil {
		return err
	}
	return document.Lock(ctx, tx, roomDocumentIDs)
}

// admissionActorIDs is the target and, for a Human, their active AnotherMe
// Agent, whose membership follows theirs.
func admissionActorIDs(ctx context.Context, queries *store.Queries, tenantID string, target store.Actor) ([]string, error) {
	if target.Kind != "human" {
		return []string{target.ID}, nil
	}
	registration, err := queries.GetAnotherMeRegistration(ctx, store.GetAnotherMeRegistrationParams{
		TenantID: tenantID, RepresentedHumanActorID: target.ID,
	})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && registration.Status != "active" {
		return []string{target.ID}, nil
	}
	if err != nil {
		return nil, err
	}
	return []string{target.ID, registration.ActorID}, nil
}

type roomMemberWrite struct {
	member        httpapi.RoomMember
	addedAgentIDs []string
	added         bool
}

func (s *Service) putRoomMemberTx(ctx context.Context, tx pgx.Tx, accountID, roomID, targetActorID string, role httpapi.RoomMemberRole, by AddedByAgent, addOnly bool) (roomMemberWrite, error) {
	queries := s.queries.WithTx(tx)
	tenantID, err := queries.GetRoomTenantID(ctx, roomID)
	if err != nil {
		return roomMemberWrite{}, err
	}
	if err := roomcreation.LockMembership(ctx, queries, roomID); err != nil {
		return roomMemberWrite{}, err
	}
	if err := rejectImmutableRoomSubtype(ctx, queries, roomID); err != nil {
		return roomMemberWrite{}, err
	}
	sideChatIDs, err := queries.ListActiveStandardSideChatIDsByParentRoom(ctx, roomID)
	if err != nil {
		return roomMemberWrite{}, err
	}
	if len(sideChatIDs) > 0 {
		if err := roomcreation.LockMemberships(ctx, queries, sideChatIDs...); err != nil {
			return roomMemberWrite{}, err
		}
	}
	authority, err := queries.GetRoomOwnerAuthority(ctx, store.GetRoomOwnerAuthorityParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return roomMemberWrite{}, err
	}
	if authority.TenantID != tenantID {
		return roomMemberWrite{}, pgx.ErrNoRows
	}
	caller, err := queries.GetActor(ctx, store.GetActorParams{ID: authority.CallerActorID, TenantID: authority.TenantID})
	if err != nil {
		return roomMemberWrite{}, err
	}
	target, err := queries.GetActor(ctx, store.GetActorParams{ID: targetActorID, TenantID: authority.TenantID})
	if err != nil {
		return roomMemberWrite{}, err
	}
	// The member write below fires a trigger that locks rooms, so every
	// membership lock must come first. AnotherMe's membership locks with the
	// target's, in Actor order, before that write.
	lockActorIDs, err := admissionActorIDs(ctx, queries, authority.TenantID, target)
	if err != nil {
		return roomMemberWrite{}, err
	}
	anotherMeAgentID := ""
	if len(lockActorIDs) > 1 {
		anotherMeAgentID = lockActorIDs[1]
	}
	if err := tenantmembership.LockAgents(ctx, queries, lockActorIDs...); err != nil {
		return roomMemberWrite{}, err
	}
	slices.Sort(lockActorIDs)
	allRoomIDs := append([]string{roomID}, sideChatIDs...)
	for _, lockedRoomID := range allRoomIDs {
		for _, actorID := range lockActorIDs {
			if err := lockRoomMembershipForUpdate(ctx, queries, lockedRoomID, actorID); err != nil {
				return roomMemberWrite{}, err
			}
		}
	}
	if err := agentruntimestate.LockRoomMembershipContexts(ctx, queries, lockActorIDs, allRoomIDs); err != nil {
		return roomMemberWrite{}, err
	}
	existing, err := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{RoomID: roomID, ActorID: targetActorID})
	if err == nil && (addOnly || existing.Role == string(role)) {
		if !addOnly && role != httpapi.Member && authority.Role != string(httpapi.Owner) {
			return roomMemberWrite{}, ErrRoomOwnerRequired
		}
		return roomMemberWrite{member: lockedRoomMemberModel(existing)}, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return roomMemberWrite{}, err
	}
	isNewMembership := errors.Is(err, pgx.ErrNoRows)
	if (!isNewMembership || role == httpapi.Owner) && authority.Role != string(httpapi.Owner) {
		return roomMemberWrite{}, ErrRoomOwnerRequired
	}
	if role == httpapi.Owner && target.Kind != "human" {
		return roomMemberWrite{}, ErrAgentCannotOwnRoom
	}
	if isNewMembership && target.Kind == "agent" {
		registration, registrationErr := queries.GetActiveAgentRegistrationForAdmission(ctx, store.GetActiveAgentRegistrationForAdmissionParams{
			ActorID: target.ID, TenantID: target.TenantID,
		})
		if errors.Is(registrationErr, pgx.ErrNoRows) {
			return roomMemberWrite{}, ErrAgentNotRegistered
		}
		if registrationErr != nil {
			return roomMemberWrite{}, registrationErr
		}
		if registration.VisibilityScope != "workspace" &&
			store.EffectiveRegistrationOwner(registration.UserArtifactOwnerActorID, registration.RepresentedHumanActorID, registration.CreatedByActorID) != caller.ID {
			return roomMemberWrite{}, ErrAgentSponsorRequired
		}
	}
	if err == nil && existing.Role == string(httpapi.Owner) && role != httpapi.Owner {
		owners, countErr := queries.CountRoomOwners(ctx, roomID)
		if countErr != nil {
			return roomMemberWrite{}, countErr
		}
		if owners <= 1 {
			return roomMemberWrite{}, ErrLastRoomOwner
		}
	}

	childThreadIDs, threadErr := queries.ListActiveChildThreadIDsByParentRooms(ctx, store.ListActiveChildThreadIDsByParentRoomsParams{
		ParentRoomIds: allRoomIDs, TenantID: authority.TenantID,
	})
	if threadErr != nil {
		return roomMemberWrite{}, threadErr
	}
	deliveryRoomIDs := append(append([]string(nil), allRoomIDs...), childThreadIDs...)
	if lockErr := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: authority.TenantID, RoomIds: deliveryRoomIDs,
	}); lockErr != nil {
		return roomMemberWrite{}, lockErr
	}

	// Documents lock before the delivery Accounts that the write below takes.
	roomDocumentIDs, lockListErr := queries.ListRoomBoundDocumentIDsForLock(ctx, roomID)
	if lockListErr != nil {
		return roomMemberWrite{}, lockListErr
	}
	if docLockErr := document.Lock(ctx, tx, roomDocumentIDs); docLockErr != nil {
		return roomMemberWrite{}, docLockErr
	}

	eventType := "room.member.added"
	var membership store.RoomMember
	if isNewMembership {
		membership, err = queries.CreateRoomMember(ctx, store.CreateRoomMemberParams{
			RoomID: roomID, TenantID: authority.TenantID, ActorID: target.ID,
			Role: string(role), AddedByActorID: caller.ID,
		})
	} else {
		eventType = "room.member.role_changed"
		membership, err = queries.UpdateRoomMemberRole(ctx, store.UpdateRoomMemberRoleParams{RoomID: roomID, ActorID: target.ID, Role: string(role)})
	}
	if err != nil {
		return roomMemberWrite{}, err
	}
	if isNewMembership {
		if err := document.RecomputeRoomMemberAdmissionAccess(
			ctx, tx, authority.TenantID, roomID, target.ID, caller.ID,
		); err != nil {
			return roomMemberWrite{}, err
		}
	}
	member := roomMemberModel(roomMemberRecord{
		roomID: membership.RoomID, tenantID: membership.TenantID, actorID: membership.ActorID,
		role: membership.Role, addedByActorID: membership.AddedByActorID,
		actorKind: target.Kind, actorDisplayName: target.DisplayName,
		adderKind: caller.Kind, adderDisplayName: caller.DisplayName,
		joinedAt: membership.JoinedAt, updatedAt: membership.UpdatedAt,
	})
	seq, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID: authority.TenantID, RoomID: roomID, EventType: eventType,
		ActorID: caller.ID, ResourceID: target.ID,
		Payload: map[string]any{"kind": eventType, "member": member},
	})
	if err != nil {
		return roomMemberWrite{}, err
	}
	// addedAgentIDs lists Agents whose membership this call newly created.
	var addedAgentIDs []string
	if isNewMembership && target.Kind == "agent" {
		if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, target.ID); err != nil {
			return roomMemberWrite{}, err
		}
		addedAgentIDs = append(addedAgentIDs, target.ID)
	}
	if eventType == "room.member.added" && target.Kind == "human" {
		if err := queries.CreateRoomMemberState(ctx, store.CreateRoomMemberStateParams{
			RoomID: roomID, ActorID: target.ID, ReadThroughRoomSeq: seq,
		}); err != nil {
			return roomMemberWrite{}, err
		}

		// A Human's AnotherMe follows them into every Room by default. Keep this
		// in the same transaction so the pair cannot diverge during admission.
		if anotherMeAgentID != "" {
			agent, agentErr := queries.GetActor(ctx, store.GetActorParams{
				ID: anotherMeAgentID, TenantID: authority.TenantID,
			})
			if agentErr != nil {
				return roomMemberWrite{}, agentErr
			}
			if _, agentErr = queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
				RoomID: roomID, ActorID: agent.ID,
			}); errors.Is(agentErr, pgx.ErrNoRows) {
				agentMembership, createErr := queries.CreateRoomMember(ctx, store.CreateRoomMemberParams{
					RoomID: roomID, TenantID: authority.TenantID, ActorID: agent.ID,
					Role: string(httpapi.Member), AddedByActorID: caller.ID,
				})
				if createErr != nil {
					return roomMemberWrite{}, createErr
				}
				agentMember := roomMemberModel(roomMemberRecord{
					roomID: agentMembership.RoomID, tenantID: agentMembership.TenantID,
					actorID: agentMembership.ActorID, role: agentMembership.Role,
					addedByActorID: agentMembership.AddedByActorID, actorKind: agent.Kind,
					actorDisplayName: agent.DisplayName, adderKind: caller.Kind,
					adderDisplayName: caller.DisplayName, joinedAt: agentMembership.JoinedAt,
					updatedAt: agentMembership.UpdatedAt,
				})
				_, err = roomevent.Append(ctx, queries, roomevent.Input{
					TenantID: authority.TenantID, RoomID: roomID, EventType: "room.member.added",
					ActorID: caller.ID, ResourceID: agent.ID,
					Payload: map[string]any{
						"kind": "room.member.added", "member": agentMember,
					},
				})
				if err != nil {
					return roomMemberWrite{}, err
				}
				if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, agent.ID); err != nil {
					return roomMemberWrite{}, err
				}
				if len(sideChatIDs) > 0 {
					if err := mirrorRoomMemberAdditionToSideChats(ctx, queries, authority.TenantID, sideChatIDs, caller, agent); err != nil {
						return roomMemberWrite{}, err
					}
				}
				addedAgentIDs = append(addedAgentIDs, agent.ID)
			} else if agentErr != nil {
				return roomMemberWrite{}, agentErr
			}
		}
	}
	if isNewMembership {
		if len(sideChatIDs) > 0 {
			if err := mirrorRoomMemberAdditionToSideChats(ctx, queries, authority.TenantID, sideChatIDs, caller, target); err != nil {
				return roomMemberWrite{}, err
			}
		}
		// One line per new member; the AnotherMe that follows a Human needs none.
		author, notice := caller, messagecreation.MemberAdded(target)
		if by.ActorID != "" {
			author, err = queries.GetActor(ctx, store.GetActorParams{ID: by.ActorID, TenantID: authority.TenantID})
			if err != nil {
				return roomMemberWrite{}, err
			}
			if by.Created {
				notice = messagecreation.AgentCreated(target, nil)
			}
		}
		if _, err := messagecreation.CreateNotice(ctx, queries, authority.TenantID, roomID, author, notice); err != nil {
			return roomMemberWrite{}, err
		}
	}
	return roomMemberWrite{member: member, addedAgentIDs: addedAgentIDs, added: isNewMembership}, nil
}

// DeleteRoomMember shares the Room lock with add and role-change, so concurrent
// operations cannot both remove the last owner. Removing a Human atomically
// revokes their active AnotherMe Agent's membership in the Room and its active
// standard Side Chats, and terminates their active /btw Side Chats under the
// parent Room inside the same transaction.
func (s *Service) DeleteRoomMember(ctx context.Context, accountID, roomID, targetActorID string) (int, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	status, err := s.deleteRoomMemberTx(ctx, tx, accountID, roomID, targetActorID)
	if err != nil {
		return 0, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, err
	}
	return status, nil
}

func (s *Service) deleteRoomMemberTx(ctx context.Context, tx pgx.Tx, accountID, roomID, targetActorID string) (int, error) {
	queries := s.queries.WithTx(tx)
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+roomID); err != nil {
		return 0, err
	}
	if err := rejectImmutableRoomSubtype(ctx, queries, roomID); err != nil {
		return 0, err
	}
	sideChatIDs, err := queries.ListActiveStandardSideChatIDsByParentRoom(ctx, roomID)
	if err != nil {
		return 0, err
	}
	btwPlan, childLockIDs, err := lockAndRefreshBtwSideChatCleanupPlan(ctx, queries, roomID, targetActorID, sideChatIDs)
	if err != nil {
		return 0, err
	}
	authority, err := queries.GetRoomOwnerAuthority(ctx, store.GetRoomOwnerAuthorityParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return 0, err
	}
	if authority.Role != string(httpapi.Owner) {
		return 0, ErrRoomOwnerRequired
	}
	baseActorIDs := []string{targetActorID}
	anotherMeAgentID := ""
	if target, targetErr := queries.GetActor(ctx, store.GetActorParams{
		ID: targetActorID, TenantID: authority.TenantID,
	}); targetErr == nil {
		baseActorIDs, err = admissionActorIDs(ctx, queries, authority.TenantID, target)
		if err != nil {
			return 0, err
		}
		if len(baseActorIDs) > 1 {
			anotherMeAgentID = baseActorIDs[1]
		}
	} else if !errors.Is(targetErr, pgx.ErrNoRows) {
		return 0, targetErr
	}
	slices.Sort(baseActorIDs)
	ownedBtwPairs, ownedBtwActorIDs, err := loadOwnedBtwMemberPairs(ctx, queries, authority.TenantID, btwPlan.ownedIDs)
	if err != nil {
		return 0, err
	}
	// The per-Agent authority locks linearize every removal in canonical Actor
	// order before any membership row lock.
	lockActorIDs := slices.Compact(slices.Sorted(slices.Values(append(slices.Clone(baseActorIDs), ownedBtwActorIDs...))))
	if err := tenantmembership.LockAgents(ctx, queries, lockActorIDs...); err != nil {
		return 0, err
	}
	var (
		member            store.GetRoomMemberForUpdateRow
		anotherMeMember   *store.GetRoomMemberForUpdateRow
		sideChatMembers   []store.GetRoomMemberForUpdateRow
		ownedBtwByRoomMap map[string][]store.GetRoomMemberForUpdateRow
	)
	allRoomIDs := append([]string{roomID}, childLockIDs...)
	err = func() error {
		for _, actorID := range baseActorIDs {
			locked, lockErr := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
				RoomID: roomID, ActorID: actorID,
			})
			if actorID == targetActorID {
				if lockErr != nil {
					return lockErr
				}
				member = locked
				continue
			}
			if errors.Is(lockErr, pgx.ErrNoRows) {
				continue
			}
			if lockErr != nil {
				return lockErr
			}
			rowCopy := locked
			anotherMeMember = &rowCopy
		}
		if member.Role == string(httpapi.Owner) {
			owners, countErr := queries.CountRoomOwners(ctx, roomID)
			if countErr != nil {
				return countErr
			}
			if owners <= 1 {
				return ErrLastRoomOwner
			}
		}
		for _, checkActorID := range []string{targetActorID, anotherMeAgentID} {
			if checkActorID == "" || (checkActorID == anotherMeAgentID && anotherMeMember == nil) {
				continue
			}
			hasPendingDecision, pendingErr := queries.HasPendingTypedCardDecisionForMember(ctx, store.HasPendingTypedCardDecisionForMemberParams{
				RoomID: roomID, ActorID: checkActorID,
			})
			if pendingErr != nil {
				return pendingErr
			}
			if hasPendingDecision {
				return ErrPendingCardDecision
			}
		}
		for _, sideChatID := range sideChatIDs {
			for _, actorID := range baseActorIDs {
				scMember, scErr := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
					RoomID: sideChatID, ActorID: actorID,
				})
				if errors.Is(scErr, pgx.ErrNoRows) {
					continue
				}
				if scErr != nil {
					return scErr
				}
				scPending, pendingErr := queries.HasPendingTypedCardDecisionForMember(ctx, store.HasPendingTypedCardDecisionForMemberParams{
					RoomID: sideChatID, ActorID: actorID,
				})
				if pendingErr != nil {
					return pendingErr
				}
				if scPending {
					return ErrPendingCardDecision
				}
				sideChatMembers = append(sideChatMembers, scMember)
			}
		}
		for _, btwID := range btwPlan.memberIDs {
			for _, actorID := range baseActorIDs {
				btwMember, btwErr := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
					RoomID: btwID, ActorID: actorID,
				})
				if errors.Is(btwErr, pgx.ErrNoRows) {
					continue
				}
				if btwErr != nil {
					return btwErr
				}
				sideChatMembers = append(sideChatMembers, btwMember)
			}
		}
		if len(ownedBtwPairs) > 0 {
			ownedBtwByRoomMap, _, err = lockRoomMembersForUpdateInBatches(ctx, queries, authority.TenantID, ownedBtwPairs)
			if err != nil {
				return err
			}
		}
		return agentruntimestate.LockRoomMembershipContexts(ctx, queries, lockActorIDs, allRoomIDs)
	}()
	if err != nil {
		return 0, err
	}
	if len(btwPlan.ownedIDs) > 0 {
		for _, btwID := range slices.Compact(slices.Sorted(slices.Values(btwPlan.ownedIDs))) {
			if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-mutation|"+btwID); err != nil {
				return 0, err
			}
		}
	}
	// Acquire delivery Room row locks (including active child Threads) and bound
	// Document locks unconditionally before membership deletion and Room events
	// so canonical lock order (rooms -> documents -> lock_document_event_scopes)
	// cannot invert against concurrent Document comment or binding writes.
	childThreadIDs, threadErr := queries.ListActiveChildThreadIDsByParentRooms(ctx, store.ListActiveChildThreadIDsByParentRoomsParams{
		TenantID:      member.TenantID,
		ParentRoomIds: allRoomIDs,
	})
	if threadErr != nil {
		return 0, threadErr
	}
	deliveryRoomIDs := slices.Compact(slices.Sorted(slices.Values(append(slices.Clone(allRoomIDs), childThreadIDs...))))
	if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: member.TenantID, RoomIds: deliveryRoomIDs,
	}); err != nil {
		return 0, err
	}
	if err := document.LockRoomScopeBoundDocuments(ctx, tx, member.TenantID, allRoomIDs); err != nil {
		return 0, err
	}
	if err := RemoveRoomMember(ctx, tx, queries, member, authority.CallerActorID); err != nil {
		return 0, err
	}
	if anotherMeMember != nil {
		if err := RemoveRoomMember(ctx, tx, queries, *anotherMeMember, authority.CallerActorID); err != nil {
			return 0, err
		}
	}
	for _, scMember := range sideChatMembers {
		if err := RemoveRoomMember(ctx, tx, queries, scMember, authority.CallerActorID); err != nil {
			return 0, err
		}
	}
	if err := terminateOwnedBtwSideChatsInTx(ctx, tx, queries, authority.CallerActorID, btwPlan.ownedIDs, ownedBtwByRoomMap); err != nil {
		return 0, err
	}
	return http.StatusNoContent, nil
}

// RemoveRoomMember revokes a membership in the caller's transaction: it
// deletes the membership, suspends the member's Contexts, recomputes its
// Document access, which disconnects its open Document connections after
// commit, and records room.member.removed.
func RemoveRoomMember(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	member store.GetRoomMemberForUpdateRow,
	initiatedByActorID string,
) error {
	if err := revokeRoomMembership(
		ctx, tx, queries, member, initiatedByActorID,
		agentruntimestate.SuspendRoomContextsForMembershipRevocation,
	); err != nil {
		return err
	}
	_, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID: member.TenantID, RoomID: member.RoomID, EventType: "room.member.removed",
		ActorID: initiatedByActorID, ResourceID: member.ActorID,
		Payload: roomevent.MemberRemoved(lockedRoomMemberModel(member)),
	})
	return err
}

// revokeRoomMembership deletes the membership row, transitions the member's
// Contexts in this Room and recomputes the member's Document access, all in
// the caller's transaction. The delete takes the Room, Document and delivery
// Account locks first. Work bound to this admission's membership_epoch_id no
// longer matches any membership row.
func revokeRoomMembership(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	member store.GetRoomMemberForUpdateRow,
	initiatedByActorID string,
	transitionContexts func(context.Context, *store.Queries, string, string, string) error,
) error {
	if err := queries.DeleteRoomMemberForMembershipEpoch(ctx, member.MembershipEpochID); err != nil {
		return err
	}
	if err := transitionContexts(ctx, queries, member.ActorID, member.RoomID, member.MembershipEpochID); err != nil {
		return err
	}
	return document.RecomputeRoomMemberRevocationAccess(
		ctx, tx, member.TenantID, member.RoomID, member.ActorID, initiatedByActorID,
	)
}

// PreflightUpdateRoom verifies without mutating state that accountID owns
// roomID inside tenantID and that roomID satisfies every Room metadata update
// precondition (not deleting, not a Direct Room, Side Chat, Channel Room, or
// Thread).
func (s *Service) PreflightUpdateRoom(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error) {
	return preflightUpdateRoomWithQueries(ctx, s.queries, accountID, tenantID, roomID)
}

func preflightUpdateRoomWithQueries(ctx context.Context, queries *store.Queries, accountID, tenantID, roomID string) (httpapi.Room, error) {
	room, _, err := checkRoomUpdatePreconditions(ctx, queries, accountID, tenantID, roomID)
	if err != nil {
		return httpapi.Room{}, err
	}
	creator, err := queries.GetActor(ctx, store.GetActorParams{ID: room.CreatedByActorID, TenantID: room.TenantID})
	if err != nil {
		return httpapi.Room{}, err
	}
	return roomModel(room, creator), nil
}

// UpdateRoom changes a Room's name or description for its owner.
func (s *Service) UpdateRoom(ctx context.Context, accountID, roomID string, request httpapi.RoomUpdateRequest) (httpapi.Room, error) {
	return s.UpdateRoomWithExpectedVersion(ctx, accountID, "", roomID, request, "")
}

// UpdateRoomWithExpectedVersion changes a Room's name or description for its
// owner, optionally scoping by tenantID and enforcing expectedStateVersion
// atomically inside the locked write transaction.
func (s *Service) UpdateRoomWithExpectedVersion(
	ctx context.Context,
	accountID, tenantID, roomID string,
	request httpapi.RoomUpdateRequest,
	expectedStateVersion string,
) (httpapi.Room, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.Room{}, err
	}
	defer tx.Rollback(ctx)
	model, err := s.updateRoomInTx(ctx, tx, accountID, tenantID, roomID, request, expectedStateVersion)
	if err != nil {
		return httpapi.Room{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.Room{}, err
	}
	return model, nil
}

func (s *Service) updateRoomInTx(
	ctx context.Context,
	tx pgx.Tx,
	accountID, tenantID, roomID string,
	request httpapi.RoomUpdateRequest,
	expectedStateVersion string,
) (httpapi.Room, error) {
	queries := store.New(tx)
	if s != nil && s.queries != nil {
		queries = s.queries.WithTx(tx)
	}
	if err := roomcreation.LockMembership(ctx, queries, roomID); err != nil {
		return httpapi.Room{}, err
	}
	room, authority, err := checkRoomUpdatePreconditions(ctx, queries, accountID, tenantID, roomID)
	if err != nil {
		return httpapi.Room{}, err
	}
	if expectedStateVersion != "" {
		currentVersion := RoomUpdateStateVersion(roomModel(room, store.Actor{}))
		if !matchesExpectedStateVersion(expectedStateVersion, currentVersion) {
			return httpapi.Room{}, ErrRoomVersionConflict
		}
	}
	name, description := room.Name, room.Description
	if request.Name != nil {
		name = strings.TrimSpace(*request.Name)
	}
	if request.Description != nil {
		description = pgtype.Text{String: *request.Description, Valid: true}
	}
	room, err = queries.UpdateRoom(ctx, store.UpdateRoomParams{ID: roomID, Name: name, Description: description})
	if err != nil {
		return httpapi.Room{}, err
	}
	creator, err := queries.GetActor(ctx, store.GetActorParams{ID: room.CreatedByActorID, TenantID: room.TenantID})
	if err != nil {
		return httpapi.Room{}, err
	}
	model := roomModel(room, creator)
	if _, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID: room.TenantID, RoomID: roomID, EventType: "room.updated",
		ActorID: authority.CallerActorID, ResourceID: roomID,
		Payload: map[string]any{"kind": "room.updated", "room": model},
	}); err != nil {
		return httpapi.Room{}, err
	}
	return model, nil
}

func checkRoomUpdatePreconditions(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, roomID string,
) (store.Room, store.GetRoomOwnerAuthorityRow, error) {
	room, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{ID: roomID, AccountID: textValue(accountID)})
	if err != nil {
		return store.Room{}, store.GetRoomOwnerAuthorityRow{}, err
	}
	if room.DeletionStartedAt.Valid || (tenantID != "" && room.TenantID != tenantID) {
		return store.Room{}, store.GetRoomOwnerAuthorityRow{}, pgx.ErrNoRows
	}
	if err := rejectImmutableRoomSubtype(ctx, queries, roomID); err != nil {
		return store.Room{}, store.GetRoomOwnerAuthorityRow{}, err
	}
	authority, err := queries.GetRoomOwnerAuthority(ctx, store.GetRoomOwnerAuthorityParams{ID: roomID, AccountID: textValue(accountID)})
	if err != nil {
		return store.Room{}, store.GetRoomOwnerAuthorityRow{}, err
	}
	if authority.Role != string(httpapi.Owner) {
		return store.Room{}, store.GetRoomOwnerAuthorityRow{}, ErrRoomOwnerRequired
	}
	return room, authority, nil
}

func rejectImmutableRoomSubtype(ctx context.Context, queries *store.Queries, roomID string) error {
	if direct, err := queries.IsDirectRoom(ctx, roomID); err != nil {
		return err
	} else if direct {
		return ErrDirectRoomImmutable
	}
	if sideChat, err := queries.IsSideChatRoom(ctx, roomID); err != nil {
		return err
	} else if sideChat {
		return ErrDirectRoomImmutable
	}
	if channel, err := queries.IsChannelRoom(ctx, roomID); err != nil {
		return err
	} else if channel {
		return ErrDirectRoomImmutable
	}
	if thread, err := queries.IsThreadRoom(ctx, roomID); err != nil {
		return err
	} else if thread {
		return ErrThreadImmutable
	}
	return nil
}

// lockRoomMembershipForUpdate locks an Actor's membership in a Room when one
// exists. It performs no validation.
func lockRoomMembershipForUpdate(ctx context.Context, queries *store.Queries, roomID, actorID string) error {
	_, err := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{RoomID: roomID, ActorID: actorID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	return err
}
