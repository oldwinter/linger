package opscanvas

import (
	"context"
	"fmt"
	"sort"
	"strings"
)

type preparedZoneUpdate struct {
	zoneID       string
	current      ProjectZone
	nextTitle    *string
	nextColor    *string
	nextRefs     *[]ZoneWikiRef
	nextRoomIDs  *[]string
	nextAgentIDs *[]string
	removedRooms []string
	removedAgent []string
}

// GetOwnedZone reads and returns an owned Project Context Zone snapshot without
// mutating persisted state.
func (e *projectZoneEngine) GetOwnedZone(scope Scope, zoneID string) (ProjectZone, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !validEndpointRawID(zoneID) {
		return ProjectZone{}, fmt.Errorf("%w: invalid zoneId", ErrInvalidInput)
	}
	var found ProjectZone
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		found = state.Zones[idx].toDomain(scope.TenantID)
		return nil
	})
	if err != nil {
		return ProjectZone{}, err
	}
	return found, nil
}

// PrepareUpdate validates update fields, member visibility, sharedWikiRef
// authorization, zone ownership, and non-archived state without committing
// changes so callers can cancel pending handoffs before persisting the update.
func (e *projectZoneEngine) PrepareUpdate(
	ctx context.Context,
	scope Scope,
	zoneID string,
	input UpdateProjectZoneInput,
	visibleNodes map[string]Node,
) (preparedZoneUpdate, error) {
	zoneID = strings.TrimSpace(zoneID)
	if !validEndpointRawID(zoneID) {
		return preparedZoneUpdate{}, fmt.Errorf("%w: invalid zoneId", ErrInvalidInput)
	}
	if input.Title == nil && input.Color == nil && input.SharedWikiRefs == nil &&
		input.MemberRoomIDs == nil && input.MemberAgentIDs == nil {
		return preparedZoneUpdate{}, fmt.Errorf("%w: at least one field must be provided for zone update", ErrInvalidInput)
	}

	prep := preparedZoneUpdate{zoneID: zoneID}
	if input.Title != nil {
		v, err := validateZoneTitle(*input.Title)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextTitle = &v
	}
	if input.Color != nil {
		v, err := validateZoneColor(*input.Color)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextColor = &v
	}
	if input.MemberRoomIDs != nil {
		v, err := normalizeAndCheckZoneMembers(ZoneMemberKindRoom, *input.MemberRoomIDs, MaxZoneMemberRooms, visibleNodes)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextRoomIDs = &v
	}
	if input.MemberAgentIDs != nil {
		v, err := normalizeAndCheckZoneMembers(ZoneMemberKindAgent, *input.MemberAgentIDs, MaxZoneMemberAgents, visibleNodes)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextAgentIDs = &v
	}
	if input.SharedWikiRefs != nil {
		v, err := e.authorizeZoneWikiRefs(ctx, scope, *input.SharedWikiRefs)
		if err != nil {
			return preparedZoneUpdate{}, err
		}
		prep.nextRefs = &v
	}

	cur, err := e.GetOwnedZone(scope, zoneID)
	if err != nil {
		return preparedZoneUpdate{}, err
	}
	if cur.IsArchived() {
		return preparedZoneUpdate{}, ErrZoneArchived
	}
	prep.current = cur
	if prep.nextRoomIDs != nil {
		prep.removedRooms = diffRemovedStrings(cur.MemberRoomIDs, *prep.nextRoomIDs)
	}
	if prep.nextAgentIDs != nil {
		prep.removedAgent = diffRemovedStrings(cur.MemberAgentIDs, *prep.nextAgentIDs)
	}
	return prep, nil
}

// ApplyUpdate commits a prepared zone update atomically under the
// tenant zone lock and returns the updated zone plus the exact room and agent
// member IDs removed by the committed write.
func (e *projectZoneEngine) ApplyUpdate(
	ctx context.Context,
	scope Scope,
	prep preparedZoneUpdate,
) (ProjectZone, []string, []string, error) {
	var (
		updated         ProjectZone
		removedRoomIDs  []string
		removedAgentIDs []string
	)
	err := e.store.withZoneLock(scope.TenantID, func() error {
		state, err := e.store.readZonesStateUnlocked(scope.TenantID)
		if err != nil {
			return err
		}
		idx := findOwnedZoneIndex(state.Zones, scope.AccountID, prep.zoneID)
		if idx < 0 {
			return ErrZoneNotFound
		}
		z := &state.Zones[idx]
		if z.ArchivedAt != nil {
			return ErrZoneArchived
		}
		if prep.nextTitle != nil {
			z.Title = *prep.nextTitle
		}
		if prep.nextColor != nil {
			z.Color = *prep.nextColor
		}
		if prep.nextRefs != nil {
			z.SharedWikiRefs = *prep.nextRefs
		}
		if prep.nextRoomIDs != nil {
			removedRoomIDs = diffRemovedStrings(z.MemberRoomIDs, *prep.nextRoomIDs)
			z.MemberRoomIDs = *prep.nextRoomIDs
		}
		if prep.nextAgentIDs != nil {
			removedAgentIDs = diffRemovedStrings(z.MemberAgentIDs, *prep.nextAgentIDs)
			z.MemberAgentIDs = *prep.nextAgentIDs
		}
		z.UpdatedAt = e.now().UTC()
		if err := e.store.writeZonesStateUnlocked(scope.TenantID, state); err != nil {
			return err
		}
		updated = z.toDomain(scope.TenantID)
		return nil
	})
	if err != nil {
		return ProjectZone{}, nil, nil, err
	}
	e.publishUpdate(ctx, scope.TenantID)
	return updated, removedRoomIDs, removedAgentIDs, nil
}

// ActiveZoneBindingsForHandoff returns the sorted, deduplicated active
// non-archived Project Context Zone IDs owned by accountID covering source or
// target, together with the matched canonical endpoint keys per zone.
func (e *projectZoneEngine) ActiveZoneBindingsForHandoff(
	tenantID, accountID string,
	source, target HandoffEndpoint,
) ([]string, map[string][]string, error) {
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if e == nil || e.store == nil || tenantID == "" || accountID == "" {
		return nil, nil, nil
	}
	srcNorm := source.Normalize()
	tgtNorm := target.Normalize()
	var (
		zoneIDs       []string
		membersByZone map[string][]string
	)
	err := e.store.withZoneLock(tenantID, func() error {
		state, readErr := e.store.readZonesStateUnlocked(tenantID)
		if readErr != nil {
			return readErr
		}
		for _, z := range state.Zones {
			if z.ArchivedAt != nil || strings.TrimSpace(z.AccountID) != accountID {
				continue
			}
			var matched []string
			if zoneContainsEndpoint(z, srcNorm) {
				matched = appendUnique(matched, srcNorm.CanonicalNodeID())
			}
			if zoneContainsEndpoint(z, tgtNorm) {
				matched = appendUnique(matched, tgtNorm.CanonicalNodeID())
			}
			if len(matched) == 0 {
				continue
			}
			sort.Strings(matched)
			zoneIDs = appendUnique(zoneIDs, z.ZoneID)
			if membersByZone == nil {
				membersByZone = make(map[string][]string)
			}
			membersByZone[z.ZoneID] = matched
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	sort.Strings(zoneIDs)
	return zoneIDs, membersByZone, nil
}

// ValidateHandoffZoneAttribution re-verifies before handoff dispatch or
// approval that every attributed zone in zoneIDs is still active, unpaused,
// owned by accountID, and still contains the bound member endpoints.
func (e *projectZoneEngine) ValidateHandoffZoneAttribution(
	tenantID, accountID string,
	zoneIDs []string,
	membersByZone map[string][]string,
	source, target HandoffEndpoint,
) (invalidZoneID, reasonCode string, err error) {
	if len(zoneIDs) == 0 {
		return "", "", nil
	}
	tenantID = strings.TrimSpace(tenantID)
	accountID = strings.TrimSpace(accountID)
	if e == nil || e.store == nil || tenantID == "" || accountID == "" {
		return strings.TrimSpace(zoneIDs[0]), "zone_deleted", nil
	}

	sortedZoneIDs := sortUnique(zoneIDs)
	srcNorm := source.Normalize()
	tgtNorm := target.Normalize()

	err = e.store.withZoneLock(tenantID, func() error {
		state, readErr := e.store.readZonesStateUnlocked(tenantID)
		if readErr != nil {
			return readErr
		}
		byID := make(map[string]persistedProjectZone, len(state.Zones))
		for _, z := range state.Zones {
			if strings.TrimSpace(z.AccountID) == accountID {
				byID[z.ZoneID] = z
			}
		}
		for _, zid := range sortedZoneIDs {
			z, exists := byID[zid]
			if !exists {
				invalidZoneID = zid
				reasonCode = "zone_deleted"
				return nil
			}
			if z.ArchivedAt != nil {
				invalidZoneID = zid
				reasonCode = "zone_archived"
				return nil
			}
			if z.Paused {
				invalidZoneID = zid
				reasonCode = "zone_paused"
				return nil
			}
			boundMembers := membersByZone[zid]
			if len(boundMembers) > 0 {
				for _, canonical := range boundMembers {
					if !zoneContainsCanonicalEndpoint(z, canonical) {
						invalidZoneID = zid
						reasonCode = "zone_member_removed"
						return nil
					}
				}
			} else if !zoneContainsEndpoint(z, srcNorm) && !zoneContainsEndpoint(z, tgtNorm) {
				invalidZoneID = zid
				reasonCode = "zone_member_removed"
				return nil
			}
		}
		return nil
	})
	if err != nil {
		return "", "", err
	}
	return invalidZoneID, reasonCode, nil
}

func zoneContainsCanonicalEndpoint(z persistedProjectZone, canonical string) bool {
	kind, id, ok := strings.Cut(strings.TrimSpace(canonical), ":")
	if !ok || id == "" {
		return false
	}
	return zoneContainsEndpoint(z, HandoffEndpoint{Kind: HandoffEndpointKind(kind), ID: id})
}

func unionStrings(a, b []string) []string {
	if len(a) == 0 && len(b) == 0 {
		return nil
	}
	combined := make([]string, 0, len(a)+len(b))
	combined = append(combined, a...)
	combined = append(combined, b...)
	return sortUnique(combined)
}

func (s *Service) updateZoneWithHandoffRevocation(
	ctx context.Context,
	scope Scope,
	zoneID string,
	input UpdateProjectZoneInput,
	visible map[string]Node,
) (ProjectZone, error) {
	prep, err := s.zones.PrepareUpdate(ctx, scope, zoneID, input, visible)
	if err != nil {
		return ProjectZone{}, err
	}
	if len(prep.removedRooms) > 0 || len(prep.removedAgent) > 0 {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, prep.current.ZoneID, "zone_member_removed", prep.removedRooms, prep.removedAgent, nil,
		); err != nil {
			return ProjectZone{}, err
		}
	}
	updated, removedRooms, removedAgents, err := s.zones.ApplyUpdate(ctx, scope, prep)
	if err != nil {
		return ProjectZone{}, err
	}
	allRooms := unionStrings(prep.removedRooms, removedRooms)
	allAgents := unionStrings(prep.removedAgent, removedAgents)
	if len(allRooms) > 0 || len(allAgents) > 0 {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, updated.ZoneID, "zone_member_removed", allRooms, allAgents, nil,
		); err != nil {
			return ProjectZone{}, err
		}
	}
	return updated, nil
}

func (s *Service) deleteZoneWithHandoffRevocation(ctx context.Context, scope Scope, zoneID string) (DeleteProjectZoneResult, error) {
	cur, err := s.zones.GetOwnedZone(scope, zoneID)
	if err != nil {
		return DeleteProjectZoneResult{}, err
	}
	if !cur.IsArchived() {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, cur.ZoneID, "zone_deleted", cur.MemberRoomIDs, cur.MemberAgentIDs, nil,
		); err != nil {
			return DeleteProjectZoneResult{}, err
		}
	}
	res, removed, err := s.zones.Delete(ctx, scope, zoneID)
	if err != nil {
		return DeleteProjectZoneResult{}, err
	}
	if !removed.IsArchived() {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, removed.ZoneID, "zone_deleted", removed.MemberRoomIDs, removed.MemberAgentIDs, nil,
		); err != nil {
			return DeleteProjectZoneResult{}, err
		}
	}
	return res, nil
}

func (s *Service) removeZoneMemberWithHandoffRevocation(
	ctx context.Context,
	scope Scope,
	zoneID string,
	input ZoneMemberMutationInput,
) (ZoneMemberMutationResult, error) {
	memberID := strings.TrimSpace(input.ID)
	if !ValidZoneMemberKind(input.Kind) || !validEndpointRawID(memberID) {
		return ZoneMemberMutationResult{}, fmt.Errorf("%w: invalid zoneId or member target", ErrInvalidInput)
	}
	cur, err := s.zones.GetOwnedZone(scope, zoneID)
	if err != nil {
		return ZoneMemberMutationResult{}, err
	}
	if cur.IsArchived() {
		return ZoneMemberMutationResult{}, ErrZoneArchived
	}
	var roomIDs, agentIDs []string
	var memberPresent bool
	switch input.Kind {
	case ZoneMemberKindRoom:
		roomIDs = []string{memberID}
		memberPresent = containsString(cur.MemberRoomIDs, memberID)
	case ZoneMemberKindAgent:
		agentIDs = []string{memberID}
		memberPresent = containsString(cur.MemberAgentIDs, memberID)
	}
	if memberPresent {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, cur.ZoneID, "zone_member_removed", roomIDs, agentIDs, nil,
		); err != nil {
			return ZoneMemberMutationResult{}, err
		}
	}
	res, err := s.zones.RemoveMember(ctx, scope, zoneID, input)
	if err != nil {
		return ZoneMemberMutationResult{}, err
	}
	if res.Changed {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, res.Zone.ZoneID, "zone_member_removed", roomIDs, agentIDs, nil,
		); err != nil {
			return ZoneMemberMutationResult{}, err
		}
	}
	return res, nil
}

func (s *Service) pauseZoneWithHandoffRevocation(ctx context.Context, scope Scope, zoneID string) (ProjectZonePauseResult, error) {
	cur, err := s.zones.GetOwnedZone(scope, zoneID)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	if cur.IsArchived() {
		return ProjectZonePauseResult{}, ErrZoneArchived
	}
	_, cancelledPre, _, err := s.handoff.CancelPendingForZone(
		ctx, scope, cur.ZoneID, cur.MemberRoomIDs, cur.MemberAgentIDs, nil,
	)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	zone, err := s.zones.SetPaused(ctx, scope, zoneID, true)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	matchedWires, cancelledPost, untouchedRunning, err := s.handoff.CancelPendingForZone(
		ctx, scope, zone.ZoneID, zone.MemberRoomIDs, zone.MemberAgentIDs,
		func(innerCtx context.Context, target HandoffEndpoint) (int, error) {
			return s.countLiveRunningForTarget(innerCtx, scope, target)
		},
	)
	if err != nil {
		return ProjectZonePauseResult{}, err
	}
	pausedRoutines := 0
	if raw, loadErr := s.reader.LoadRawState(ctx, scope, s.now().UTC()); loadErr == nil {
		pausedRoutines = countEnabledRoutinesInZone(raw.Automations, scope.AccountID, zone.MemberRoomIDs, zone.MemberAgentIDs)
	}
	return ProjectZonePauseResult{
		Zone:                         zone,
		PausedHandoffWireCount:       matchedWires,
		CancelledPendingHandoffCount: cancelledPre + cancelledPost,
		PausedRoutineCount:           pausedRoutines,
		UntouchedRunningCount:        untouchedRunning,
	}, nil
}

func (s *Service) archiveZoneWithHandoffRevocation(ctx context.Context, scope Scope, zoneID string) (ProjectZoneArchiveResult, error) {
	cur, err := s.zones.GetOwnedZone(scope, zoneID)
	if err != nil {
		return ProjectZoneArchiveResult{}, err
	}
	if !cur.IsArchived() {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, cur.ZoneID, "zone_archived", cur.MemberRoomIDs, cur.MemberAgentIDs, nil,
		); err != nil {
			return ProjectZoneArchiveResult{}, err
		}
	}
	res, mutated, err := s.zones.Archive(ctx, scope, zoneID)
	if err != nil {
		return ProjectZoneArchiveResult{}, err
	}
	if mutated {
		if _, _, _, err := s.handoff.CancelPendingForZoneWithReason(
			ctx, scope, res.Zone.ZoneID, "zone_archived", res.Zone.MemberRoomIDs, res.Zone.MemberAgentIDs, nil,
		); err != nil {
			return ProjectZoneArchiveResult{}, err
		}
	}
	return res, nil
}
