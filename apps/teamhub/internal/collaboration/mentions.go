package collaboration

import (
	"context"
	"errors"
	"sort"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrInvalidMention reports a reference that does not name an eligible Room member.
var ErrInvalidMention = errors.New("message reference target is not a matching Room member")

func resolveAndAdmitMessageMentions(ctx context.Context, queries *store.Queries, tenantID, roomID string, caller store.Actor, content MessageContent, mirrorSideChatIDs []string) ([]store.Actor, error) {
	expectedKinds := make(map[string]string)
	for _, segment := range content.segments {
		discriminator, err := segment.Discriminator()
		if err != nil {
			return nil, err
		}
		if discriminator != "reference" {
			continue
		}
		reference, err := segment.AsReferenceSegment()
		if err != nil {
			return nil, err
		}
		expectedKind := "human"
		if reference.TargetType == httpapi.ReferenceSegmentTargetTypeAgent {
			expectedKind = "agent"
		}
		if existing, found := expectedKinds[reference.Target]; found && existing != expectedKind {
			return nil, ErrInvalidMention
		}
		expectedKinds[reference.Target] = expectedKind
	}
	if len(expectedKinds) == 0 {
		return nil, nil
	}
	targetIDs := make([]string, 0, len(expectedKinds))
	for targetID := range expectedKinds {
		targetIDs = append(targetIDs, targetID)
	}
	sort.Strings(targetIDs)
	targets, err := queries.ListTenantMentionTargets(ctx, store.ListTenantMentionTargetsParams{TenantID: tenantID, Column2: targetIDs})
	if err != nil {
		return nil, err
	}
	if len(targets) != len(targetIDs) {
		return nil, ErrInvalidMention
	}
	membershipRoomID, neverAdmit, err := mentionMembershipRoom(ctx, queries, roomID)
	if err != nil {
		return nil, err
	}
	for _, target := range targets {
		if expectedKinds[target.ID] != target.Kind {
			return nil, ErrInvalidMention
		}
		_, membershipErr := queries.GetRoomMemberForNoKeyUpdate(ctx, store.GetRoomMemberForNoKeyUpdateParams{
			RoomID: membershipRoomID, ActorID: target.ID,
		})
		if membershipErr == nil {
			if target.Kind == "agent" {
				_, registrationErr := queries.GetActiveAgentRegistrationForAdmission(ctx, store.GetActiveAgentRegistrationForAdmissionParams{
					ActorID: target.ID, TenantID: tenantID,
				})
				if errors.Is(registrationErr, pgx.ErrNoRows) {
					return nil, ErrInvalidMention
				}
				if registrationErr != nil {
					return nil, registrationErr
				}
			}
			continue
		}
		if !errors.Is(membershipErr, pgx.ErrNoRows) {
			return nil, membershipErr
		}
		if neverAdmit {
			return nil, ErrInvalidMention
		}
		if direct, directErr := queries.IsDirectRoom(ctx, roomID); directErr != nil {
			return nil, directErr
		} else if direct {
			return nil, ErrInvalidMention
		}
		if sideChat, sideChatErr := queries.IsSideChatRoom(ctx, roomID); sideChatErr != nil {
			return nil, sideChatErr
		} else if sideChat {
			return nil, ErrInvalidMention
		}
		if channel, channelErr := queries.IsChannelRoom(ctx, roomID); channelErr != nil {
			return nil, channelErr
		} else if channel {
			return nil, ErrInvalidMention
		}
		if target.Kind == "agent" {
			registration, registrationErr := queries.GetActiveAgentRegistrationForAdmission(ctx, store.GetActiveAgentRegistrationForAdmissionParams{
				ActorID: target.ID, TenantID: tenantID,
			})
			if errors.Is(registrationErr, pgx.ErrNoRows) {
				return nil, ErrInvalidMention
			}
			if registrationErr != nil {
				return nil, registrationErr
			}
			if registration.VisibilityScope != "workspace" &&
				store.EffectiveRegistrationOwner(registration.UserArtifactOwnerActorID, registration.RepresentedHumanActorID, registration.CreatedByActorID) != caller.ID {
				return nil, ErrInvalidMention
			}
		}
		membership, createErr := queries.CreateRoomMember(ctx, store.CreateRoomMemberParams{
			RoomID: roomID, TenantID: tenantID, ActorID: target.ID,
			Role: string(httpapi.Member), AddedByActorID: caller.ID,
		})
		if createErr != nil {
			return nil, createErr
		}
		member := roomMemberModel(roomMemberRecord{
			roomID: membership.RoomID, tenantID: membership.TenantID, actorID: membership.ActorID,
			role: membership.Role, addedByActorID: membership.AddedByActorID,
			actorKind: target.Kind, actorDisplayName: target.DisplayName,
			adderKind: caller.Kind, adderDisplayName: caller.DisplayName,
			joinedAt: membership.JoinedAt, updatedAt: membership.UpdatedAt,
		})
		seq, eventErr := roomevent.Append(ctx, queries, roomevent.Input{
			TenantID: tenantID, RoomID: roomID, EventType: "room.member.added",
			ActorID: caller.ID, ResourceID: target.ID,
			Payload: map[string]any{
				"kind": "room.member.added", "member": member,
			},
		})
		if eventErr != nil {
			return nil, eventErr
		}
		if target.Kind == "agent" {
			if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, target.ID); err != nil {
				return nil, err
			}
		}
		if target.Kind == "human" {
			if stateErr := queries.CreateRoomMemberState(ctx, store.CreateRoomMemberStateParams{
				RoomID: roomID, ActorID: target.ID, ReadThroughRoomSeq: seq,
			}); stateErr != nil {
				return nil, stateErr
			}
		}
		// The notice precedes the Message that mentioned the new member.
		if _, err := messagecreation.CreateNotice(ctx, queries, tenantID, roomID, caller, messagecreation.MemberAdded(target)); err != nil {
			return nil, err
		}
		if len(mirrorSideChatIDs) > 0 {
			if err := mirrorRoomMemberAdditionToSideChats(ctx, queries, tenantID, mirrorSideChatIDs, caller, target); err != nil {
				return nil, err
			}
		}
	}
	return targets, nil
}

func mirrorRoomMemberAdditionToSideChats(
	ctx context.Context,
	queries *store.Queries,
	tenantID string,
	sideChatIDs []string,
	caller, target store.Actor,
) error {
	for _, sideChatID := range sideChatIDs {
		_, err := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
			RoomID: sideChatID, ActorID: target.ID,
		})
		if err == nil {
			continue
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		membership, createErr := queries.CreateRoomMember(ctx, store.CreateRoomMemberParams{
			RoomID: sideChatID, TenantID: tenantID, ActorID: target.ID,
			Role: string(httpapi.Member), AddedByActorID: caller.ID,
		})
		if createErr != nil {
			return createErr
		}
		member := roomMemberModel(roomMemberRecord{
			roomID: membership.RoomID, tenantID: membership.TenantID, actorID: membership.ActorID,
			role: membership.Role, addedByActorID: membership.AddedByActorID,
			actorKind: target.Kind, actorDisplayName: target.DisplayName,
			adderKind: caller.Kind, adderDisplayName: caller.DisplayName,
			joinedAt: membership.JoinedAt, updatedAt: membership.UpdatedAt,
		})
		seq, eventErr := roomevent.Append(ctx, queries, roomevent.Input{
			TenantID: tenantID, RoomID: sideChatID, EventType: "room.member.added",
			ActorID: caller.ID, ResourceID: target.ID,
			Payload: map[string]any{"kind": "room.member.added", "member": member},
		})
		if eventErr != nil {
			return eventErr
		}
		if target.Kind == "human" {
			if stateErr := queries.CreateRoomMemberState(ctx, store.CreateRoomMemberStateParams{
				RoomID: sideChatID, ActorID: target.ID, ReadThroughRoomSeq: seq,
			}); stateErr != nil {
				return stateErr
			}
		}
	}
	if target.Kind == "agent" {
		if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, target.ID); err != nil {
			return err
		}
	}
	return nil
}

func expandEveryoneMentions(
	ctx context.Context,
	queries *store.Queries,
	room store.Room,
	collaborationRoomID string,
	content MessageContent,
	existing []store.Actor,
) ([]store.Actor, bool, error) {
	if room.SideChatKind == string(httpapi.Btw) {
		return existing, false, nil
	}
	if !HasEveryoneMention(content.segments) {
		return existing, false, nil
	}
	isDirect, err := queries.IsDirectRoom(ctx, collaborationRoomID)
	if err != nil {
		return nil, false, err
	}
	if isDirect {
		return existing, false, nil
	}
	isChannel, err := queries.IsChannelRoom(ctx, collaborationRoomID)
	if err != nil {
		return nil, false, err
	}
	if isChannel {
		return existing, false, nil
	}
	agents, err := queries.ListActiveRoomAgentsForSideChat(ctx, store.ListActiveRoomAgentsForSideChatParams{
		RoomID: collaborationRoomID, TenantID: room.TenantID,
	})
	if err != nil {
		return nil, false, err
	}
	merged := make([]store.Actor, 0, len(existing)+len(agents))
	seen := make(map[string]struct{}, len(existing)+len(agents))
	for _, target := range existing {
		if _, dup := seen[target.ID]; dup {
			continue
		}
		seen[target.ID] = struct{}{}
		merged = append(merged, target)
	}
	for _, agent := range agents {
		if _, dup := seen[agent.ID]; dup {
			continue
		}
		seen[agent.ID] = struct{}{}
		merged = append(merged, store.Actor{
			ID: agent.ID, TenantID: agent.TenantID, Kind: agent.Kind,
			DisplayName: agent.DisplayName, AccountID: agent.AccountID,
			Handle: agent.Handle, CreatedAt: agent.CreatedAt,
		})
	}
	return merged, true, nil
}

func mentionMembershipRoom(ctx context.Context, queries *store.Queries, roomID string) (string, bool, error) {
	thread, err := queries.GetThreadRoomByRoomID(ctx, roomID)
	if errors.Is(err, pgx.ErrNoRows) {
		return roomID, false, nil
	}
	if err != nil {
		return "", false, err
	}
	return thread.ParentRoomID, true, nil
}
